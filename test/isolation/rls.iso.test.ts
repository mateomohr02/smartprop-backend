import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

/** Tablas de datos personales de terceros (todavia no existen: D20 les prohibe politicas de superadmin). */
const PII_TABLES = ["Contact", "Lead", "LeadActivity", "Visit", "Consent"];
/** Unicas tablas donde D20 da acceso a superadmin (lectura; escritura solo en Tenant). */
const SUPERADMIN_TABLES = ["AuditLog", "ErrorLog", "OutboxJob", "Tenant"];

describe("aislamiento · roles, RLS y privilegios (Postgres real, rol app)", () => {
  let pg: TestPostgres;
  let app: Client;
  let migrator: Client;
  let seed: SeedResult;
  /** Tablas con columna tenantId + Tenant (identidad por id): todas con RLS. */
  let rlsTables: string[];

  async function tenantIdTables(): Promise<string[]> {
    const { rows } = await migrator.query<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
         AND EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = c.oid AND a.attname = 'tenantId' AND NOT a.attisdropped)
       ORDER BY c.relname`,
    );
    return rows.map((row) => row.relname);
  }

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    seed = await seedTwoTenants(migrator);
    rlsTables = [...(await tenantIdTables()), "Tenant"].sort();
  });

  afterAll(async () => {
    await app?.end();
    await migrator?.end();
    await pg?.stop();
  });

  describe("roles de base de datos", () => {
    it("app: sin superusuario ni BYPASSRLS; migrator: con BYPASSRLS pero sin superusuario", async () => {
      const { rows } = await migrator.query<{
        rolname: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolreplication: boolean;
      }>(
        `SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication
         FROM pg_roles WHERE rolname IN ('app','migrator','readonly') ORDER BY rolname`,
      );
      const byName = Object.fromEntries(rows.map((row) => [row.rolname, row]));
      for (const name of ["app", "migrator", "readonly"]) {
        expect(byName[name]?.rolsuper, name).toBe(false);
        expect(byName[name]?.rolcreatedb, name).toBe(false);
        expect(byName[name]?.rolcreaterole, name).toBe(false);
        expect(byName[name]?.rolreplication, name).toBe(false);
      }
      expect(byName.app?.rolbypassrls).toBe(false);
      expect(byName.readonly?.rolbypassrls).toBe(false);
      expect(byName.migrator?.rolbypassrls).toBe(true);
    });

    it("migrator es dueño de todas las tablas; app no es dueño de ninguna", async () => {
      const { rows } = await migrator.query<{ tablename: string; tableowner: string }>(
        `SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public'`,
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.tableowner, row.tablename).toBe("migrator");
    });

    it("app solo tiene SELECT/INSERT/UPDATE/DELETE; AuditLog solo SELECT e INSERT; Tenant sin DELETE", async () => {
      const privileges = [
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "TRUNCATE",
        "REFERENCES",
        "TRIGGER",
      ];
      const { rows: tables } = await migrator.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'SequelizeMeta'`,
      );
      for (const { tablename } of tables) {
        for (const privilege of privileges) {
          const { rows } = await migrator.query<{ ok: boolean }>(
            `SELECT has_table_privilege('app', format('%I', $1::text), $2) AS ok`,
            [tablename, privilege],
          );
          const expected =
            tablename === "AuditLog"
              ? ["SELECT", "INSERT"]
              : tablename === "Tenant"
                ? ["SELECT", "INSERT", "UPDATE"]
                : ["SELECT", "INSERT", "UPDATE", "DELETE"];
          expect(rows[0]!.ok, `${tablename} ${privilege}`).toBe(expected.includes(privilege));
        }
      }
    });

    it("app y readonly no pueden crear objetos (esquema public ni base) y readonly no lee tablas", async () => {
      for (const role of ["app", "readonly"]) {
        const { rows } = await migrator.query<{ schema_create: boolean; db_create: boolean }>(
          `SELECT has_schema_privilege($1, 'public', 'CREATE') AS schema_create,
                  has_database_privilege($1, current_database(), 'CREATE') AS db_create`,
          [role],
        );
        expect(rows[0], role).toEqual({ schema_create: false, db_create: false });
      }
      const readonly = await pg.connect("readonly");
      try {
        await expectSqlState(readonly.query(`SELECT 1 FROM "User"`), "42501");
        await expectSqlState(readonly.query(`SELECT 1 FROM "Tenant"`), "42501");
      } finally {
        await readonly.end();
      }
    });

    it("app no puede DROP, ALTER, TRUNCATE ni crear tablas", async () => {
      for (const table of ["User", "Tenant", "OutboxJob", "AuditLog"]) {
        await expectSqlState(app.query(`DROP TABLE "${table}"`), "42501");
        await expectSqlState(app.query(`ALTER TABLE "${table}" ADD COLUMN x int`), "42501");
        await expectSqlState(
          app.query(`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY`),
          "42501",
        );
        await expectSqlState(app.query(`TRUNCATE "${table}"`), "42501");
      }
      await expectSqlState(app.query(`CREATE TABLE evil (id int)`), "42501");
      await expectSqlState(app.query(`CREATE POLICY p ON "User" USING (true)`), "42501");
    });

    it("AuditLog: app solo inserta y lee; UPDATE, DELETE y TRUNCATE fallan aun en el tenant propio", async () => {
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        expect(await countRows(c, "AuditLog")).toBe(1);
      });
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const { rowCount } = await c.query(
          `INSERT INTO "AuditLog" ("tenantId","entity","entityId","action")
           VALUES ($1,'Tenant',$1,'update')`,
          [seed.a.id],
        );
        expect(rowCount).toBe(1);
        expect(await countRows(c, "AuditLog")).toBe(2);
      });
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(`UPDATE "AuditLog" SET "action" = 'x'`), "42501"),
      );
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(`DELETE FROM "AuditLog"`), "42501"),
      );
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(`TRUNCATE "AuditLog"`), "42501"),
      );
      // Tampoco el superadmin puede reescribir la auditoria.
      await inContext(app, { role: "superadmin" }, (c) =>
        expectSqlState(c.query(`UPDATE "AuditLog" SET "action" = 'x'`), "42501"),
      );
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "AuditLog" ("tenantId","entity","entityId","action") VALUES ($1,'Tenant',$1,'x')`,
            [seed.b.id],
          ),
          "42501",
        ),
      );
    });
  });

  describe("catalogo: RLS habilitado y forzado (toda tabla con tenantId)", () => {
    it("la lista generada desde pg_class incluye las tablas de tenant conocidas", () => {
      expect(rlsTables).toEqual(
        [
          "AuditLog",
          "ErrorLog",
          "Invitation",
          "OutboxJob",
          "PasswordResetToken",
          "RefreshToken",
          "Tenant",
          "User",
        ].sort(),
      );
    });

    it("toda tabla con columna tenantId (y Tenant) tiene RLS habilitado, forzado y una politica de aislamiento", async () => {
      const { rows } = await migrator.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
        [rlsTables],
      );
      expect(rows.map((row) => row.relname).sort()).toEqual(rlsTables);
      for (const row of rows) {
        expect(row.relrowsecurity, `${row.relname} sin RLS`).toBe(true);
        expect(row.relforcerowsecurity, `${row.relname} sin FORCE`).toBe(true);
        const { rows: policies } = await migrator.query<{ policyname: string }>(
          `SELECT policyname FROM pg_policies
           WHERE schemaname = 'public' AND tablename = $1 AND policyname LIKE 'tenant_isolation%'`,
          [row.relname],
        );
        expect(policies.length, `${row.relname} sin politica tenant_isolation`).toBeGreaterThan(0);
      }
    });

    it("las politicas de aislamiento usan app.tenant_id con NULLIF (fallan cerrado) en USING y WITH CHECK", async () => {
      const { rows } = await migrator.query<{
        tablename: string;
        policyname: string;
        cmd: string;
        qual: string | null;
        with_check: string | null;
      }>(
        `SELECT tablename, policyname, cmd, qual, with_check FROM pg_policies
         WHERE schemaname = 'public' AND policyname LIKE 'tenant_isolation%'`,
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const policy of rows) {
        const label = `${policy.tablename}.${policy.policyname}`;
        if (policy.cmd !== "INSERT") expect(policy.qual, label).toContain("app.tenant_id");
        if (policy.cmd !== "SELECT" && policy.cmd !== "DELETE") {
          expect(policy.with_check, label).toContain("app.tenant_id");
        }
        for (const expr of [policy.qual, policy.with_check]) {
          if (expr) expect(expr, label).toContain("NULLIF");
        }
      }
    });

    it("LoginRateLimit es global (sin tenantId y sin RLS, decision de modelo-datos.md)", async () => {
      const { rows } = await migrator.query<{ relrowsecurity: boolean }>(
        `SELECT relrowsecurity FROM pg_class WHERE relname = 'LoginRateLimit' AND relkind = 'r'`,
      );
      expect(rows[0]?.relrowsecurity).toBe(false);
      expect(rlsTables).not.toContain("LoginRateLimit");
    });
  });

  describe("SEC-10 · sin app.tenant_id el rol app no ve filas", () => {
    it("cada tabla de tenant devuelve 0 filas aunque tenga datos (generado desde pg_class)", async () => {
      for (const table of rlsTables) {
        expect(
          await countRows(migrator, table),
          `${table}: la siembra debe tener filas`,
        ).toBeGreaterThan(0);
        expect(await countRows(app, table), `${table} filtra filas sin tenant`).toBe(0);
        await inContext(app, null, async (c) => {
          expect(await countRows(c, table), `${table} en transaccion sin contexto`).toBe(0);
        });
      }
    });

    it("tras usar un tenant en la conexion, la siguiente transaccion sin contexto vuelve a ver 0 filas", async () => {
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        expect(await countRows(c, "User")).toBeGreaterThan(0);
      });
      expect(await countRows(app, "User")).toBe(0);
    });

    it("un tenantId inexistente o vacio tampoco ve filas", async () => {
      for (const tenantId of ["00000000-0000-4000-8000-000000000000", ""]) {
        await inContext(app, { tenantId }, async (c) => {
          for (const table of rlsTables) {
            expect(await countRows(c, table), `${table} con tenant ${tenantId || "(vacio)"}`).toBe(
              0,
            );
          }
        });
      }
    });

    it("con el tenant A solo se ven filas de A; con B, solo las de B", async () => {
      for (const [mine, other] of [
        [seed.a.id, seed.b.id],
        [seed.b.id, seed.a.id],
      ] as const) {
        await inContext(app, { tenantId: mine }, async (c) => {
          for (const table of rlsTables) {
            const column = table === "Tenant" ? "id" : "tenantId";
            expect(await countRows(c, table, `"${column}" = '${mine}'`), table).toBeGreaterThan(0);
            expect(await countRows(c, table, `"${column}" = '${other}'`), table).toBe(0);
            // Las filas sin tenant (tenantId nulo) tampoco son visibles desde un tenant.
            expect(await countRows(c, table, `"${column}" IS NULL`), table).toBe(0);
            expect(await countRows(c, table), table).toBe(
              await countRows(c, table, `"${column}" = '${mine}'`),
            );
          }
        });
      }
    });

    it("WITH CHECK: un tenant no puede escribir filas de otro ni mover las propias", async () => {
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey") VALUES ($1,'email','cruzado')`,
            [seed.b.id],
          ),
          "42501",
        ),
      );
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(
          c.query(`UPDATE "OutboxJob" SET "tenantId" = $1 WHERE "id" = $2`, [
            seed.b.id,
            seed.a.outboxId,
          ]),
          "42501",
        ),
      );
      // Un tenant no puede tocar las filas de otro: 0 filas afectadas (no las ve).
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const updated = await c.query(`UPDATE "OutboxJob" SET "attempts" = 9 WHERE "id" = $1`, [
          seed.b.outboxId,
        ]);
        expect(updated.rowCount).toBe(0);
        const deleted = await c.query(`DELETE FROM "User" WHERE "id" = $1`, [seed.b.ownerId]);
        expect(deleted.rowCount).toBe(0);
      });
      const { rows } = await migrator.query<{ attempts: number }>(
        `SELECT "attempts" FROM "OutboxJob" WHERE "id" = $1`,
        [seed.b.outboxId],
      );
      expect(rows[0]?.attempts).toBe(0);
    });

    it("el tenant lee y actualiza solo su fila de Tenant, y no puede crear ni borrar tenants", async () => {
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const updated = await c.query(`UPDATE "Tenant" SET "legalName" = 'A SA' WHERE "id" = $1`, [
          seed.a.id,
        ]);
        expect(updated.rowCount).toBe(1);
        const other = await c.query(`UPDATE "Tenant" SET "legalName" = 'x' WHERE "id" = $1`, [
          seed.b.id,
        ]);
        expect(other.rowCount).toBe(0);
      });
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(
          c.query(`INSERT INTO "Tenant" ("slug","timezone") VALUES ('intruso','America/Cordoba')`),
          "42501",
        ),
      );
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(`DELETE FROM "Tenant" WHERE "id" = $1`, [seed.a.id]), "42501"),
      );
    });
  });

  describe("SEC-11 · el superadmin no accede a datos personales (D20)", () => {
    it("ninguna politica de superadmin referencia Contact, Lead, LeadActivity, Visit ni Consent", async () => {
      const { rows } = await migrator.query<{ tablename: string; policyname: string }>(
        `SELECT tablename, policyname FROM pg_policies
         WHERE schemaname = 'public'
           AND (coalesce(qual, '') ILIKE '%superadmin%' OR coalesce(with_check, '') ILIKE '%superadmin%')`,
      );
      const tables = [...new Set(rows.map((row) => row.tablename))].sort();
      for (const pii of PII_TABLES) expect(tables).not.toContain(pii);
      // Solo las tablas que el backoffice necesita segun D20.
      expect(tables).toEqual([...SUPERADMIN_TABLES].sort());
    });

    it("la politica de superadmin es solo lectura salvo en Tenant", async () => {
      const { rows } = await migrator.query<{ tablename: string; cmd: string }>(
        `SELECT tablename, cmd FROM pg_policies
         WHERE schemaname = 'public' AND policyname LIKE 'superadmin_%' ORDER BY tablename`,
      );
      for (const policy of rows) {
        if (policy.tablename === "Tenant") expect(policy.cmd).toBe("ALL");
        else expect(policy.cmd, policy.tablename).toBe("SELECT");
      }
    });

    it("con app.role = 'superadmin' las tablas de datos personales que existan devuelven 0 filas", async () => {
      const { rows } = await migrator.query<{ relname: string }>(
        `SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY($1::text[])`,
        [PII_TABLES],
      );
      // Hoy ninguna existe: cuando se creen, este bucle las cubre sin cambios.
      await inContext(app, { role: "superadmin" }, async (c) => {
        for (const { relname } of rows) expect(await countRows(c, relname), relname).toBe(0);
      });
    });

    it("la receta de politicas deja a una tabla de datos personales sin acceso de superadmin ni system", async () => {
      // Tabla de prueba con la receta de la skill (RLS + FORCE + tenant_isolation) y sin politica de superadmin.
      await migrator.query(`
        CREATE TABLE "PiiProbe" ("id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "tenantId" uuid NOT NULL REFERENCES "Tenant"("id"));
        ALTER TABLE "PiiProbe" ENABLE ROW LEVEL SECURITY;
        ALTER TABLE "PiiProbe" FORCE ROW LEVEL SECURITY;
        CREATE POLICY tenant_isolation ON "PiiProbe"
          USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
          WITH CHECK ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
        GRANT SELECT, INSERT, UPDATE, DELETE ON "PiiProbe" TO app;
        INSERT INTO "PiiProbe" ("tenantId") VALUES ('${seed.a.id}'), ('${seed.b.id}');
      `);
      try {
        await inContext(app, { role: "superadmin" }, async (c) => {
          expect(await countRows(c, "PiiProbe")).toBe(0);
        });
        await inContext(app, { role: "system" }, async (c) => {
          expect(await countRows(c, "PiiProbe")).toBe(0);
        });
        // Superadmin actuando dentro de un tenant concreto sigue viendo solo ese tenant (no es un pase libre).
        await inContext(app, { role: "superadmin", tenantId: seed.a.id }, async (c) => {
          expect(await countRows(c, "PiiProbe")).toBe(1);
        });
        await inContext(app, { tenantId: seed.a.id }, async (c) => {
          expect(await countRows(c, "PiiProbe")).toBe(1);
        });
      } finally {
        await migrator.query(`DROP TABLE "PiiProbe"`);
      }
    });

    it("superadmin: lee Tenant, ErrorLog, OutboxJob y AuditLog de todos los tenants; no lee User, RefreshToken, Invitation ni PasswordResetToken", async () => {
      await inContext(app, { role: "superadmin" }, async (c) => {
        for (const table of SUPERADMIN_TABLES) {
          expect(await countRows(c, table), table).toBe(await countRows(migrator, table));
        }
        for (const table of ["User", "RefreshToken", "Invitation", "PasswordResetToken"]) {
          expect(await countRows(c, table), table).toBe(0);
        }
      });
    });

    it("superadmin: escribe Tenant pero no ErrorLog, OutboxJob ni tablas de usuarios", async () => {
      await inContext(app, { role: "superadmin" }, async (c) => {
        const created = await c.query(
          `INSERT INTO "Tenant" ("slug","timezone") VALUES ('nuevo-por-superadmin','America/Sao_Paulo') RETURNING "id"`,
        );
        expect(created.rowCount).toBe(1);
        const updated = await c.query(`UPDATE "Tenant" SET "wave" = 'w1' WHERE "id" = $1`, [
          seed.a.id,
        ]);
        expect(updated.rowCount).toBe(1);
      });
      // Sin politica de escritura para superadmin, el UPDATE no alcanza ninguna fila.
      await inContext(app, { role: "superadmin" }, async (c) => {
        const updated = await c.query(`UPDATE "ErrorLog" SET "status" = 'resolved'`);
        expect(updated.rowCount).toBe(0);
        const deleted = await c.query(`DELETE FROM "OutboxJob"`);
        expect(deleted.rowCount).toBe(0);
      });
      const { rows: unchanged } = await migrator.query(
        `SELECT 1 FROM "ErrorLog" WHERE "status" <> 'open'`,
      );
      expect(unchanged).toHaveLength(0);
      await inContext(app, { role: "superadmin" }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey") VALUES ($1,'email','sa')`,
            [seed.a.id],
          ),
          "42501",
        ),
      );
      await inContext(app, { role: "superadmin" }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "User" ("tenantId","role","email","emailNorm","passwordHash") VALUES ($1,'agent','sa@example.com','sa@example.com','h')`,
            [seed.a.id],
          ),
          "42501",
        ),
      );
    });

    it("superadmin que opera sobre un tenant concreto puede registrar su AuditLog (aislamiento del tenant)", async () => {
      await inContext(app, { role: "superadmin", tenantId: seed.a.id }, async (c) => {
        const inserted = await c.query(
          `INSERT INTO "AuditLog" ("tenantId","entity","entityId","action") VALUES ($1,'Tenant',$1,'update')`,
          [seed.a.id],
        );
        expect(inserted.rowCount).toBe(1);
      });
    });
  });

  describe("D20 · el rol system solo lista Tenant", () => {
    it("system lee todos los Tenant y ninguna otra tabla; no escribe", async () => {
      await inContext(app, { role: "system" }, async (c) => {
        expect(await countRows(c, "Tenant")).toBe(await countRows(migrator, "Tenant"));
        for (const table of rlsTables.filter((t) => t !== "Tenant")) {
          expect(await countRows(c, table), table).toBe(0);
        }
      });
      await inContext(app, { role: "system" }, (c) =>
        expectSqlState(
          c.query(`INSERT INTO "Tenant" ("slug","timezone") VALUES ('x-system','America/Cordoba')`),
          "42501",
        ),
      );
      await inContext(app, { role: "system" }, async (c) => {
        const updated = await c.query(`UPDATE "Tenant" SET "wave" = 'x'`);
        expect(updated.rowCount).toBe(0);
      });
    });

    it("un valor de app.role inventado no concede nada", async () => {
      for (const role of ["admin", "SUPERADMIN", "superadmin ", "aggregator", "auth"]) {
        await app.query("BEGIN");
        try {
          await app.query("SELECT set_config('app.role', $1, true)", [role]);
          for (const table of rlsTables) {
            expect(await countRows(app, table), `${table} con rol ${role}`).toBe(0);
          }
        } finally {
          await app.query("ROLLBACK");
        }
      }
    });
  });
});
