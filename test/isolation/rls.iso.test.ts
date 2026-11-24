import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { METRIC_PARTITION_NAME_REGEX } from "../../src/db/metric-partitions.js";
import { tenantIsolationPolicy } from "../../src/db/rls.js";
import { MODEL_REGISTRY, type ModelRegistration } from "../../src/db/tenant-models.js";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

/** Tablas de datos personales de terceros (todavia no existen: D20 les prohibe politicas de superadmin). */
const PII_TABLES = ["Contact", "Lead", "LeadActivity", "Visit", "Consent"];
/**
 * Unicas tablas donde D20 da acceso a superadmin. Lectura de todas; escritura solo en `Tenant`, en el pedido de exportacion
 * (D25) y, desde M9-02, en la configuracion del sitio, el onboarding y los add-ons (`TenantFeature`): `TenantSite`,
 * `TenantSiteVersion`, `OnboardingRun`, `OnboardingChecklistItem`. `Deployment` solo se lee (lo escribe el script de platform).
 */
const SUPERADMIN_TABLES = [
  "AuditLog",
  "Charge",
  "DataExport",
  "Deployment",
  "ErrorLog",
  "OnboardingChecklistItem",
  "OnboardingRun",
  "OutboxJob",
  "Payment",
  "Subscription",
  "Tenant",
  "TenantFeature",
  "TenantSite",
  "TenantSiteVersion",
];
/** Catalogos globales de D9 (migracion 013): el superadmin los administra; son datos compartidos, no personales. */
const CATALOG_ADMIN_TABLES = [
  "Amenity",
  "Country",
  "Department",
  "Locality",
  "Neighborhood",
  "PropertyType",
  "Province",
  "RoomType",
];

/** Particiones diarias de `MetricEvent` (M6-02): heredan privilegios del padre y llevan su propio RLS. */
const isPartition = (table: string): boolean => METRIC_PARTITION_NAME_REGEX.test(table);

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

    it("app solo tiene SELECT/INSERT/UPDATE/DELETE; las tablas append-only (AuditLog, ListingStatusHistory) solo SELECT e INSERT; Tenant sin DELETE", async () => {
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
          // Los privilegios reducidos se declaran en MODEL_REGISTRY (appPrivileges) y se comparan con la base.
          const registration = (MODEL_REGISTRY as Record<string, ModelRegistration>)[
            isPartition(tablename) ? "MetricEvent" : tablename
          ];
          const expected: readonly string[] =
            tablename === "Tenant"
              ? ["SELECT", "INSERT", "UPDATE"]
              : (registration?.appPrivileges ?? ["SELECT", "INSERT", "UPDATE", "DELETE"]);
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
      expect(rlsTables.filter((table) => !isPartition(table))).toEqual(
        [
          "AuditLog",
          "Charge",
          "Consent",
          "Contact",
          "DataExport",
          "Deployment",
          "ErrorLog",
          "Invitation",
          "Lead",
          "LeadActivity",
          "Listing",
          "ListingImpressionDay",
          "ListingStatusHistory",
          "ListingTranslation",
          "MetricEvent",
          "MetricRejection",
          "MetricSummary",
          "MetricSummaryDay",
          "OnboardingChecklistItem",
          "OnboardingRun",
          "OutboxJob",
          "PasswordResetToken",
          "Payment",
          "Post",
          "PostListing",
          "PostTranslation",
          "Property",
          "PropertyAmenity",
          "PropertyMedia",
          "PropertyRoom",
          "RefreshToken",
          "SearchEvent",
          "SearchSummary",
          "SitePreviewSession",
          "SitePreviewUse",
          "Subscription",
          "Tenant",
          "TenantFeature",
          "TenantSite",
          "TenantSiteVersion",
          "User",
          "Visit",
        ].sort(),
      );
    });

    it("las particiones diarias de MetricEvent existen y estan incluidas en el catalogo de RLS", () => {
      const partitions = rlsTables.filter(isPartition);
      expect(partitions.length).toBeGreaterThanOrEqual(9);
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
      for (const table of rlsTables.filter((name) => !isPartition(name))) {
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

    it("las particiones de MetricEvent (consulta directa) aplican su propio RLS: sin tenant 0 filas; con tenant, solo las propias", async () => {
      const partitions = rlsTables.filter(isPartition);
      let withData = 0;
      for (const table of partitions) {
        const total = await countRows(migrator, table);
        withData += total > 0 ? 1 : 0;
        expect(await countRows(app, table), `${table} filtra filas sin tenant`).toBe(0);
        for (const [mine, other] of [
          [seed.a.id, seed.b.id],
          [seed.b.id, seed.a.id],
        ] as const) {
          await inContext(app, { tenantId: mine }, async (c) => {
            expect(await countRows(c, table, `"tenantId" = '${other}'`), table).toBe(0);
            expect(await countRows(c, table), table).toBe(
              await countRows(c, table, `"tenantId" = '${mine}'`),
            );
          });
        }
      }
      // La siembra (hoy, UTC) cae en una particion: la prueba no es vacua.
      expect(withData).toBeGreaterThan(0);
    });

    it("con el tenant A solo se ven filas de A; con B, solo las de B", async () => {
      for (const [mine, other] of [
        [seed.a.id, seed.b.id],
        [seed.b.id, seed.a.id],
      ] as const) {
        await inContext(app, { tenantId: mine }, async (c) => {
          for (const table of rlsTables.filter((name) => !isPartition(name))) {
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
      // Solo las tablas de D20 mas las filas propias del superadmin (ampliacion de D20).
      // Y los catalogos globales de D9 (migracion 013), que el superadmin administra.
      expect(tables).toEqual(
        [
          ...SUPERADMIN_TABLES,
          "RefreshToken",
          "User",
          ...CATALOG_ADMIN_TABLES,
          "CommercialInquiry", // RLS por rol (050): el backoffice gestiona las consultas comerciales (global, sin datos de tenant)
        ].sort(),
      );
      for (const table of ["User", "RefreshToken"]) {
        const { rows: self } = await migrator.query<{
          qual: string | null;
          with_check: string | null;
        }>(
          `SELECT qual, with_check FROM pg_policies
           WHERE schemaname = 'public' AND tablename = $1 AND policyname LIKE 'superadmin_%'`,
          [table],
        );
        for (const policy of self) {
          const text = `${policy.qual ?? ""} ${policy.with_check ?? ""}`;
          expect(text, table).toContain("app.user_id");
          expect(text, table).toContain("IS NULL");
        }
      }
    });

    it("las politicas de superadmin: lectura, su AuditLog, sus propias filas y Tenant; DELETE solo de TenantFeature", async () => {
      const { rows } = await migrator.query<{ tablename: string; cmd: string }>(
        `SELECT tablename, cmd FROM pg_policies
         WHERE schemaname = 'public' AND policyname LIKE 'superadmin_%' ORDER BY tablename`,
      );
      const summary = rows.map((policy) => `${policy.tablename}:${policy.cmd}`).sort();
      expect(summary).toEqual(
        [
          ...CATALOG_ADMIN_TABLES.map((table) => `${table}:ALL`), // superadmin_write / superadmin_all (D9)
          "AuditLog:INSERT", // superadmin_audit_insert
          "AuditLog:SELECT",
          // D43 (055): el backoffice lee los cobros y escribe SOLO la configuracion (INSERT pending o waived; UPDATE de un pending).
          "Charge:INSERT",
          "Charge:SELECT",
          "Charge:UPDATE",
          "DataExport:INSERT", // superadmin_audit_insert (M8-04: el pedido de exportacion, con app.audit_tenant_id)
          "DataExport:SELECT",
          "DataExport:UPDATE", // superadmin_audit_update (D25: contar una descarga; un disparador limita la columna)
          "Deployment:SELECT", // M9-02: solo lectura (lo escribe el script de platform)
          "ErrorLog:SELECT",
          "ErrorLog:UPDATE", // B3: resolver o reabrir un error (un trigger limita las columnas a `status`)
          // M9-02 (D20, backoffice): el onboarding se lee y se escribe lo minimo.
          "OnboardingChecklistItem:INSERT",
          "OnboardingChecklistItem:SELECT",
          "OnboardingChecklistItem:UPDATE",
          "OnboardingRun:SELECT",
          "OnboardingRun:UPDATE",
          "OutboxJob:INSERT", // superadmin_export_insert (M8-04: solo el job `export`)
          "OutboxJob:INSERT", // superadmin_revalidate_insert: solo `revalidate` de un tenant (M9-02)
          "OutboxJob:SELECT",
          "OutboxJob:UPDATE", // B3: solo failed -> pending (superadmin_retry)
          "Payment:SELECT", // superadmin_read (D20: el backoffice lee pagos; M8-02)
          "RefreshToken:INSERT",
          "RefreshToken:SELECT",
          "RefreshToken:UPDATE",
          "Subscription:SELECT", // superadmin_read (D20; M8-02)
          "Tenant:ALL",
          // M9-02 (045): el superadmin administra add-ons y features a medida; un tenant no.
          "TenantFeature:DELETE",
          "TenantFeature:INSERT",
          "TenantFeature:SELECT",
          "TenantFeature:UPDATE",
          "TenantSite:INSERT", // M9-02: el editor del sitio (D1.7)
          "TenantSite:SELECT",
          "TenantSite:UPDATE",
          "TenantSiteVersion:INSERT", // historial inmutable: sin UPDATE ni DELETE
          "TenantSiteVersion:SELECT",
          "User:SELECT",
          "User:UPDATE",
        ].sort(),
      );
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
      // Tabla de prueba con la receta compartida (tenantIsolationPolicy) y sin politica de superadmin.
      await migrator.query(`
        CREATE TABLE "PiiProbe" ("id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "tenantId" uuid NOT NULL REFERENCES "Tenant"("id"));
        ${tenantIsolationPolicy("PiiProbe")}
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
        // Superadmin con un tenant en el contexto sigue sin ver nada (no hereda tenant_isolation).
        await inContext(app, { role: "superadmin", tenantId: seed.a.id }, async (c) => {
          expect(await countRows(c, "PiiProbe")).toBe(0);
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

    it("superadmin: escribe Tenant y solo el estado de ErrorLog; no borra OutboxJob ni toca tablas de usuarios", async () => {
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
      // B3 (migracion 034): el superadmin SOLO cambia el `status` de un error; cualquier otra columna la bloquea el trigger.
      await inContext(app, { role: "superadmin" }, async (c) => {
        const updated = await c.query(`UPDATE "ErrorLog" SET "status" = 'resolved'`);
        expect(updated.rowCount).toBeGreaterThan(0);
      });
      for (const column of ["\"message\" = 'x'", '"count" = 99', '"tenantId" = NULL']) {
        await inContext(app, { role: "superadmin" }, (c) =>
          expectSqlState(c.query(`UPDATE "ErrorLog" SET ${column}`), "42501"),
        );
      }
      // Los envios: nunca se borran; el UPDATE solo alcanza los `failed` y para pasarlos a `pending`.
      await inContext(app, { role: "superadmin" }, async (c) => {
        const deleted = await c.query(`DELETE FROM "OutboxJob"`);
        expect(deleted.rowCount).toBe(0);
        const notFailed = await c.query(
          `UPDATE "OutboxJob" SET "status" = 'pending' WHERE "status" <> 'failed'`,
        );
        expect(notFailed.rowCount).toBe(0);
      });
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

    it("superadmin registra el AuditLog de un tenant con app.audit_tenant_id", async () => {
      await inContext(app, { role: "superadmin", auditTenantId: seed.a.id }, async (c) => {
        const inserted = await c.query(
          `INSERT INTO "AuditLog" ("tenantId","entity","entityId","action") VALUES ($1,'Tenant',$1,'update')`,
          [seed.a.id],
        );
        expect(inserted.rowCount).toBe(1);
      });
    });
  });

  describe("B1 · el superadmin nunca hereda el aislamiento de un tenant (D20, SEC-11)", () => {
    const TENANT_USER_TABLES = ["User", "RefreshToken", "Invitation", "PasswordResetToken"];
    const insertUserA = `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
                         VALUES ($1,'agent','intruso@example.com','intruso@example.com','Intruso','h')`;

    it("aunque se fije app.tenant_id junto a app.role = 'superadmin', tenant_isolation no concede nada", async () => {
      await inContext(app, { role: "superadmin", tenantId: seed.a.id }, async (c) => {
        for (const table of TENANT_USER_TABLES) {
          expect(await countRows(c, table), table).toBe(0);
        }
        expect(await countRows(c, "ErrorLog", `"tenantId" = '${seed.a.id}'`)).toBe(1);
      });
      await inContext(app, { role: "superadmin", tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(insertUserA, [seed.a.id]), "42501"),
      );
      await inContext(app, { role: "superadmin", tenantId: seed.a.id }, async (c) => {
        const updated = await c.query(
          `UPDATE "User" SET "isActive" = false WHERE "tenantId" = $1`,
          [seed.a.id],
        );
        expect(updated.rowCount).toBe(0);
        const deleted = await c.query(`DELETE FROM "Invitation" WHERE "tenantId" = $1`, [
          seed.a.id,
        ]);
        expect(deleted.rowCount).toBe(0);
      });
      await inContext(app, { role: "system", tenantId: seed.a.id }, async (c) => {
        for (const table of TENANT_USER_TABLES) {
          expect(await countRows(c, table), `system+tenant ${table}`).toBe(0);
        }
      });
    });

    it("la tabla de PII de prueba tampoco es visible ni escribible con superadmin + tenant", async () => {
      await migrator.query(`
        CREATE TABLE "PiiProbe" ("id" uuid PRIMARY KEY DEFAULT gen_random_uuid(), "tenantId" uuid NOT NULL REFERENCES "Tenant"("id"));
        ${tenantIsolationPolicy("PiiProbe")}
        GRANT SELECT, INSERT, UPDATE, DELETE ON "PiiProbe" TO app;
        INSERT INTO "PiiProbe" ("tenantId") VALUES ('${seed.a.id}'), ('${seed.b.id}');
      `);
      try {
        await inContext(app, { role: "superadmin", tenantId: seed.a.id }, async (c) => {
          expect(await countRows(c, "PiiProbe")).toBe(0);
        });
        await inContext(app, { role: "superadmin", tenantId: seed.a.id }, (c) =>
          expectSqlState(
            c.query(`INSERT INTO "PiiProbe" ("tenantId") VALUES ($1)`, [seed.a.id]),
            "42501",
          ),
        );
        await inContext(app, { role: "superadmin", auditTenantId: seed.a.id }, async (c) => {
          expect(await countRows(c, "PiiProbe")).toBe(0);
        });
        await inContext(app, { role: "superadmin", userId: seed.superadminId }, async (c) => {
          expect(await countRows(c, "PiiProbe")).toBe(0);
        });
        await inContext(app, { tenantId: seed.a.id }, async (c) => {
          expect(await countRows(c, "PiiProbe")).toBe(1);
        });
      } finally {
        await migrator.query(`DROP TABLE "PiiProbe"`);
      }
    });

    it("app.audit_tenant_id solo habilita el INSERT de AuditLog con rol superadmin, no lecturas del tenant", async () => {
      await inContext(app, { role: "superadmin", auditTenantId: seed.a.id }, async (c) => {
        for (const table of TENANT_USER_TABLES) {
          expect(await countRows(c, table), table).toBe(0);
        }
        const inserted = await c.query(
          `INSERT INTO "AuditLog" ("tenantId","entity","entityId","action") VALUES ($1,'Tenant',$1,'update')`,
          [seed.a.id],
        );
        expect(inserted.rowCount).toBe(1);
        await expectSqlState(
          c.query(
            `INSERT INTO "AuditLog" ("tenantId","entity","entityId","action") VALUES ($1,'Tenant',$1,'update')`,
            [seed.b.id],
          ),
          "42501",
        );
      });
      // Sin rol superadmin, auditTenantId no sirve de nada.
      for (const ctx of [
        { auditTenantId: seed.a.id },
        { role: "system" as const, auditTenantId: seed.a.id },
      ]) {
        await inContext(app, ctx, (c) =>
          expectSqlState(
            c.query(
              `INSERT INTO "AuditLog" ("tenantId","entity","entityId","action") VALUES ($1,'Tenant',$1,'update')`,
              [seed.a.id],
            ),
            "42501",
          ),
        );
      }
      // Un tenant no puede auditar a otro mediante ese GUC.
      await inContext(app, { tenantId: seed.a.id, auditTenantId: seed.b.id }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "AuditLog" ("tenantId","entity","entityId","action") VALUES ($1,'Tenant',$1,'update')`,
            [seed.b.id],
          ),
          "42501",
        ),
      );
    });
  });

  describe("Ampliacion de D20 · filas con tenantId nulo", () => {
    it("el superadmin solo ve y edita SU fila de User (app.user_id), sin INSERT ni DELETE", async () => {
      await inContext(app, { role: "superadmin", userId: seed.superadminId }, async (c) => {
        const { rows } = await c.query<{ id: string }>(`SELECT "id" FROM "User"`);
        expect(rows.map((row) => row.id)).toEqual([seed.superadminId]);
        const own = await c.query(`UPDATE "User" SET "name" = 'Root 2' WHERE "id" = $1`, [
          seed.superadminId,
        ]);
        expect(own.rowCount).toBe(1);
        const others = await c.query(`UPDATE "User" SET "name" = 'x' WHERE "id" <> $1`, [
          seed.superadminId,
        ]);
        expect(others.rowCount).toBe(0);
        const deleted = await c.query(`DELETE FROM "User"`);
        expect(deleted.rowCount).toBe(0);
      });
      await inContext(app, { role: "superadmin", userId: seed.superadminId }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash","totpSecretEnc")
             VALUES (NULL,'superadmin','r2@example.com','r2@example.com','R2','h','enc')`,
          ),
          "42501",
        ),
      );
      // No puede reasignarse una fila a otro tenant ni cambiar de dueño.
      await inContext(app, { role: "superadmin", userId: seed.superadminId }, (c) =>
        expectSqlState(
          c.query(`UPDATE "User" SET "id" = gen_random_uuid() WHERE "id" = $1`, [
            seed.superadminId,
          ]),
          "42501",
        ),
      );
    });

    it("el superadmin con otro app.user_id (o sin el) no ve la fila del superadmin; un tenant tampoco", async () => {
      for (const ctx of [
        { role: "superadmin" as const, userId: seed.a.ownerId },
        { role: "superadmin" as const },
        { role: "system" as const, userId: seed.superadminId },
        { userId: seed.superadminId },
        { tenantId: seed.a.id, userId: seed.superadminId },
      ]) {
        await inContext(app, ctx, async (c) => {
          expect(await countRows(c, "User", `"tenantId" IS NULL`), JSON.stringify(ctx)).toBe(0);
          expect(
            await countRows(c, "RefreshToken", `"tenantId" IS NULL`),
            JSON.stringify(ctx),
          ).toBe(0);
        });
      }
    });

    it("RefreshToken: el superadmin lee, inserta y rota solo los suyos; no borra", async () => {
      await inContext(app, { role: "superadmin", userId: seed.superadminId }, async (c) => {
        expect(await countRows(c, "RefreshToken")).toBe(1);
        const inserted = await c.query(
          `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt")
           VALUES ($1,NULL,'rt-root-2',gen_random_uuid(), now() + interval '30 days')`,
          [seed.superadminId],
        );
        expect(inserted.rowCount).toBe(1);
        const rotated = await c.query(
          `UPDATE "RefreshToken" SET "revokedAt" = now() WHERE "userId" = $1`,
          [seed.superadminId],
        );
        expect(rotated.rowCount).toBe(2);
        const deleted = await c.query(`DELETE FROM "RefreshToken"`);
        expect(deleted.rowCount).toBe(0);
      });
      await inContext(app, { role: "superadmin", userId: seed.superadminId }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt")
             VALUES ($1,NULL,'rt-ajeno',gen_random_uuid(), now() + interval '30 days')`,
            [seed.a.ownerId],
          ),
          "42501",
        ),
      );
      await inContext(app, { role: "superadmin", userId: seed.superadminId }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt")
             VALUES ($1,$2,'rt-de-tenant',gen_random_uuid(), now() + interval '30 days')`,
            [seed.a.ownerId, seed.a.id],
          ),
          "42501",
        ),
      );
    });

    it("AuditLog, ErrorLog y OutboxJob: system y superadmin insertan filas sin tenant; nadie mas, nada mas", async () => {
      const insertsByTable: Record<string, string> = {
        AuditLog: `INSERT INTO "AuditLog" ("tenantId","entity","entityId","action") VALUES (NULL,'Tenant',gen_random_uuid(),'create')`,
        ErrorLog: `INSERT INTO "ErrorLog" ("fingerprint","source","errorType","message") VALUES ('fp-' || gen_random_uuid(),'api','Error','global')`,
        OutboxJob: `INSERT INTO "OutboxJob" ("type","idempotencyKey") VALUES ('admin_alert','global-' || gen_random_uuid())`,
      };
      for (const [table, sql] of Object.entries(insertsByTable)) {
        for (const ctx of [{ role: "system" as const }, { role: "superadmin" as const }]) {
          await inContext(app, ctx, async (c) => {
            const inserted = await c.query(sql);
            expect(inserted.rowCount, `${table} ${ctx.role}`).toBe(1);
          });
        }
        // Un tenant no inserta filas sin tenant, ni sin contexto.
        await inContext(app, { tenantId: seed.a.id }, (c) => expectSqlState(c.query(sql), "42501"));
        await inContext(app, null, (c) => expectSqlState(c.query(sql), "42501"));
        // Con RETURNING, `system` solo lee lo insertado si la tabla le da SELECT sobre filas nulas (OutboxJob, 010).
        await inContext(app, { role: "system" }, async (c) => {
          if (table === "OutboxJob") {
            expect((await c.query(`${sql} RETURNING "id"`)).rowCount).toBe(1);
          } else {
            await expectSqlState(c.query(`${sql} RETURNING "id"`), "42501");
          }
        });
        // `system` no borra nada; solo lee/modifica las filas SIN tenant de OutboxJob (010) y nunca las de un tenant.
        await inContext(app, { role: "system" }, async (c) => {
          if (table === "OutboxJob") {
            const nulls = await countRows(migrator, table, `"tenantId" IS NULL`);
            expect(await countRows(c, table), table).toBe(nulls);
            const updated = await c.query(`UPDATE "${table}" SET "attempts" = "attempts"`);
            expect(updated.rowCount, table).toBe(nulls);
          } else {
            expect(await countRows(c, table), table).toBe(0);
          }
          if (table !== "AuditLog") {
            if (table !== "OutboxJob") {
              const updated = await c.query(`UPDATE "${table}" SET "createdAt" = now()`);
              expect(updated.rowCount, table).toBe(0);
            }
            const deleted = await c.query(`DELETE FROM "${table}"`);
            expect(deleted.rowCount, table).toBe(0);
          }
        });
        // El superadmin lee todo, incluidas las filas sin tenant, pero no modifica sus columnas (B3, migracion 034: de
        // `ErrorLog` solo `status`; de `OutboxJob` solo failed -> pending, y no hay fallidos aca).
        await inContext(app, { role: "superadmin" }, async (c) => {
          expect(await countRows(c, table, `"tenantId" IS NULL`), table).toBeGreaterThan(0);
          if (table === "ErrorLog") {
            await expectSqlState(c.query(`UPDATE "ErrorLog" SET "createdAt" = now()`), "42501");
          } else if (table !== "AuditLog") {
            const updated = await c.query(`UPDATE "${table}" SET "createdAt" = now()`);
            expect(updated.rowCount, table).toBe(0);
          }
        });
        // Un tenant nunca ve las filas sin tenant.
        await inContext(app, { tenantId: seed.a.id }, async (c) => {
          expect(await countRows(c, table, `"tenantId" IS NULL`), table).toBe(0);
        });
      }
    });

    it("AuditLog sigue sin UPDATE ni DELETE para todos, tambien sobre filas sin tenant", async () => {
      for (const ctx of [
        { role: "system" as const },
        { role: "superadmin" as const },
        { tenantId: seed.a.id },
      ]) {
        await inContext(app, ctx, (c) =>
          expectSqlState(c.query(`UPDATE "AuditLog" SET "action" = 'x'`), "42501"),
        );
        await inContext(app, ctx, (c) =>
          expectSqlState(c.query(`DELETE FROM "AuditLog"`), "42501"),
        );
      }
    });
  });

  describe("M1 · columnas de Tenant que puede editar un contexto de tenant", () => {
    it("el tenant edita legalName, cuit y brokerLicense", async () => {
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const updated = await c.query(
          `UPDATE "Tenant" SET "legalName" = 'A SA', "cuit" = '20123456786', "brokerLicense" = 'M-1', "updatedAt" = now()
           WHERE "id" = $1`,
          [seed.a.id],
        );
        expect(updated.rowCount).toBe(1);
      });
    });

    it.each([
      ["status", `'blocked'`],
      ["siteApiKeyEnc", `'enc:otra'`],
      ["revalidateSecretEnc", `'enc:otra'`],
      ["wave", `'w9'`],
      ["domain", `'otro.example.com'`],
      ["siteUrl", `'https://otro.example.com'`],
      ["vercelProjectId", `'prj_x'`],
      ["slug", `'otro-slug'`],
      ["timezone", `'America/Sao_Paulo'`],
    ])("el tenant NO puede modificar %s", async (column, value) => {
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(
          c.query(`UPDATE "Tenant" SET "${column}" = ${value} WHERE "id" = $1`, [seed.a.id]),
          "42501",
        ),
      );
    });

    it("el superadmin si puede modificarlas; system solo puede cambiar status (010)", async () => {
      await inContext(app, { role: "superadmin" }, async (c) => {
        const updated = await c.query(
          `UPDATE "Tenant" SET "status" = 'past_due', "wave" = 'w1', "domain" = 'a.example.com' WHERE "id" = $1`,
          [seed.a.id],
        );
        expect(updated.rowCount).toBe(1);
      });
      await inContext(app, { role: "system" }, async (c) => {
        const updated = await c.query(`UPDATE "Tenant" SET "status" = 'blocked'`);
        expect(updated.rowCount).toBe(2);
      });
      await inContext(app, { role: "system" }, (c) =>
        expectSqlState(c.query(`UPDATE "Tenant" SET "wave" = 'w9'`), "42501"),
      );
    });
  });

  describe("D20 · el rol system solo lista Tenant", () => {
    it("system lee todos los Tenant, solo las filas nulas de OutboxJob y ninguna otra tabla", async () => {
      await inContext(app, { role: "system" }, async (c) => {
        expect(await countRows(c, "Tenant")).toBe(await countRows(migrator, "Tenant"));
        expect(await countRows(c, "OutboxJob")).toBe(
          await countRows(migrator, "OutboxJob", `"tenantId" IS NULL`),
        );
        for (const table of rlsTables.filter((t) => !["Tenant", "OutboxJob"].includes(t))) {
          expect(await countRows(c, table), table).toBe(0);
        }
      });
      await inContext(app, { role: "system" }, (c) =>
        expectSqlState(
          c.query(`INSERT INTO "Tenant" ("slug","timezone") VALUES ('x-system','America/Cordoba')`),
          "42501",
        ),
      );
      await inContext(app, { role: "system" }, (c) =>
        expectSqlState(c.query(`UPDATE "Tenant" SET "wave" = 'x'`), "42501"),
      );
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
