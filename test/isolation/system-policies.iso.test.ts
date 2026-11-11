import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

/** Columnas de Tenant distintas de `status` y `updatedAt`, con un valor nuevo valido para cada una. */
const PROTECTED_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["id", "gen_random_uuid()"],
  ["slug", "'otro-slug'"],
  ["timezone", "'America/Sao_Paulo'"],
  ["domain", "'otro.example.com'"],
  ["siteUrl", "'https://otro.example.com'"],
  ["legalName", "'Otra SA'"],
  ["cuit", "'20-00000000-1'"],
  ["brokerLicense", "'CUCICBA 1'"],
  ["revalidateSecretEnc", "'enc:otro'"],
  ["siteApiKeyEnc", "'enc:otra-clave'"],
  ["vercelProjectId", "'prj_otro'"],
  ["wave", "'w9'"],
  ["createdAt", "now() - interval '1 day'"],
];

describe("aislamiento · politicas de system para el worker (segunda ampliacion de D20)", () => {
  let pg: TestPostgres;
  let app: Client;
  let migrator: Client;
  let seed: SeedResult;
  let aJob: string;
  let bJob: string;
  let globalJob: string;

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    seed = await seedTwoTenants(migrator);
    aJob = seed.a.outboxId;
    bJob = seed.b.outboxId;
    const { rows } = await migrator.query<{ id: string }>(
      `SELECT "id" FROM "OutboxJob" WHERE "tenantId" IS NULL`,
    );
    globalJob = rows[0]!.id;
  });

  afterAll(async () => {
    await app?.end();
    await migrator?.end();
    await pg?.stop();
  });

  describe("OutboxJob con tenantId nulo", () => {
    it("system lee SOLO las filas sin tenant: no ve las de A ni las de B", async () => {
      await inContext(app, { role: "system" }, async (c) => {
        const { rows } = await c.query<{ id: string; tenantId: string | null }>(
          `SELECT "id", "tenantId" FROM "OutboxJob"`,
        );
        expect(rows.map((row) => row.id)).toEqual([globalJob]);
        expect(rows.every((row) => row.tenantId === null)).toBe(true);
        expect(await countRows(c, "OutboxJob", `"tenantId" = '${seed.a.id}'`)).toBe(0);
        expect(await countRows(c, "OutboxJob", `"tenantId" = '${seed.b.id}'`)).toBe(0);
        expect(await countRows(c, "OutboxJob", `"id" = '${aJob}'`)).toBe(0);
      });
    });

    it("system con app.tenant_id fijado tampoco ve las filas de ese tenant", async () => {
      await inContext(app, { role: "system", tenantId: seed.a.id }, async (c) => {
        expect(await countRows(c, "OutboxJob", `"tenantId" IS NOT NULL`)).toBe(0);
        expect(await countRows(c, "OutboxJob")).toBe(1);
      });
    });

    it("FOR UPDATE SKIP LOCKED funciona para system sobre las filas sin tenant", async () => {
      await inContext(app, { role: "system" }, async (c) => {
        const { rows } = await c.query<{ id: string }>(
          `SELECT "id" FROM "OutboxJob" WHERE "status" = 'pending' ORDER BY "id" FOR UPDATE SKIP LOCKED`,
        );
        expect(rows.map((row) => row.id)).toEqual([globalJob]);
      });
      // Si otra transaccion tiene la fila bloqueada, SKIP LOCKED la saltea (dos runners no la toman a la vez).
      const other = await pg.connect("app");
      try {
        await inContext(app, { role: "system" }, async (c) => {
          await c.query(`SELECT "id" FROM "OutboxJob" WHERE "id" = $1 FOR UPDATE`, [globalJob]);
          await inContext(other, { role: "system" }, async (o) => {
            const { rows } = await o.query(
              `SELECT "id" FROM "OutboxJob" WHERE "tenantId" IS NULL FOR UPDATE SKIP LOCKED`,
            );
            expect(rows).toHaveLength(0);
          });
        });
      } finally {
        await other.end();
      }
    });

    it("system actualiza las filas sin tenant, pero no puede asignarles un tenant", async () => {
      await inContext(app, { role: "system" }, async (c) => {
        const updated = await c.query(
          `UPDATE "OutboxJob" SET "attempts" = 3, "lastError" = 'x' WHERE "id" = $1`,
          [globalJob],
        );
        expect(updated.rowCount).toBe(1);
      });
      await inContext(app, { role: "system" }, (c) =>
        expectSqlState(
          c.query(`UPDATE "OutboxJob" SET "tenantId" = $1 WHERE "id" = $2`, [seed.a.id, globalJob]),
          "42501",
        ),
      );
    });

    it("system no actualiza ni borra filas de A ni de B (0 filas afectadas)", async () => {
      await inContext(app, { role: "system" }, async (c) => {
        for (const id of [aJob, bJob]) {
          const updated = await c.query(
            `UPDATE "OutboxJob" SET "status" = 'failed' WHERE "id" = $1`,
            [id],
          );
          expect(updated.rowCount, `UPDATE ${id}`).toBe(0);
          const deleted = await c.query(`DELETE FROM "OutboxJob" WHERE "id" = $1`, [id]);
          expect(deleted.rowCount, `DELETE ${id}`).toBe(0);
        }
        const all = await c.query(`UPDATE "OutboxJob" SET "status" = 'failed'`);
        expect(all.rowCount).toBe(1); // solo la fila global
      });
      const { rows } = await migrator.query<{ status: string }>(
        `SELECT "status" FROM "OutboxJob" WHERE "id" = ANY($1::uuid[])`,
        [[aJob, bJob]],
      );
      expect(rows.every((row) => row.status === "pending")).toBe(true);
    });

    it("system no puede DELETE (ni siquiera de las filas sin tenant)", async () => {
      await inContext(app, { role: "system" }, async (c) => {
        const deleted = await c.query(`DELETE FROM "OutboxJob"`);
        expect(deleted.rowCount).toBe(0);
      });
      expect(await countRows(migrator, "OutboxJob", `"id" = '${globalJob}'`)).toBe(1);
    });

    it("system no inserta filas con tenant; las filas sin tenant si (y ahora las puede leer con RETURNING)", async () => {
      await inContext(app, { role: "system" }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey") VALUES ($1,'email','sys-a')`,
            [seed.a.id],
          ),
          "42501",
        ),
      );
      await inContext(app, { role: "system" }, async (c) => {
        const inserted = await c.query(
          `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey") VALUES (NULL,'admin_alert','sys-null') RETURNING "id"`,
        );
        expect(inserted.rowCount).toBe(1);
      });
    });

    it("un contexto de tenant (A o B) sigue sin ver ni tocar las filas nulas", async () => {
      for (const tenantId of [seed.a.id, seed.b.id]) {
        await inContext(app, { tenantId }, async (c) => {
          expect(await countRows(c, "OutboxJob", `"tenantId" IS NULL`)).toBe(0);
          const updated = await c.query(`UPDATE "OutboxJob" SET "attempts" = 9 WHERE "id" = $1`, [
            globalJob,
          ]);
          expect(updated.rowCount).toBe(0);
        });
      }
      await inContext(app, null, async (c) => {
        expect(await countRows(c, "OutboxJob")).toBe(0);
      });
    });

    it("el superadmin conserva la lectura de todo el outbox y no escribe", async () => {
      await inContext(app, { role: "superadmin" }, async (c) => {
        expect(await countRows(c, "OutboxJob")).toBe(await countRows(migrator, "OutboxJob"));
        const updated = await c.query(`UPDATE "OutboxJob" SET "attempts" = 9`);
        expect(updated.rowCount).toBe(0);
      });
    });
  });

  describe("Tenant.status para system", () => {
    it("system actualiza status (y updatedAt) de un tenant", async () => {
      await inContext(app, { role: "system" }, async (c) => {
        const updated = await c.query(
          `UPDATE "Tenant" SET "status" = 'past_due', "updatedAt" = now() WHERE "id" = $1`,
          [seed.a.id],
        );
        expect(updated.rowCount).toBe(1);
        const { rows } = await c.query<{ status: string }>(
          `SELECT "status" FROM "Tenant" WHERE "id" = $1`,
          [seed.a.id],
        );
        expect(rows[0]?.status).toBe("past_due");
      });
      // La transaccion se revirtio: nada quedo cambiado.
      const { rows } = await migrator.query<{ status: string }>(
        `SELECT "status" FROM "Tenant" WHERE "id" = ANY($1::uuid[])`,
        [[seed.a.id, seed.b.id]],
      );
      expect(rows.every((row) => row.status === "active")).toBe(true);
    });

    it("un status fuera del enum sigue rechazado por el CHECK", async () => {
      await inContext(app, { role: "system" }, (c) =>
        expectSqlState(
          c.query(`UPDATE "Tenant" SET "status" = 'inventado' WHERE "id" = $1`, [seed.a.id]),
          "23514",
        ),
      );
    });

    it.each(PROTECTED_COLUMNS)(
      "system no puede modificar la columna %s (42501)",
      async (column, value) => {
        await inContext(app, { role: "system" }, (c) =>
          expectSqlState(
            c.query(`UPDATE "Tenant" SET "${column}" = ${value} WHERE "id" = $1`, [seed.a.id]),
            "42501",
          ),
        );
      },
    );

    it("system no puede modificar una columna protegida junto con status", async () => {
      await inContext(app, { role: "system" }, (c) =>
        expectSqlState(
          c.query(`UPDATE "Tenant" SET "status" = 'blocked', "wave" = 'w1' WHERE "id" = $1`, [
            seed.a.id,
          ]),
          "42501",
        ),
      );
    });

    it("system no puede INSERT ni DELETE en Tenant", async () => {
      await inContext(app, { role: "system" }, (c) =>
        expectSqlState(
          c.query(`INSERT INTO "Tenant" ("slug","timezone") VALUES ('intruso','America/Cordoba')`),
          "42501",
        ),
      );
      // app no tiene el privilegio DELETE sobre Tenant: la baja es un cambio de estado.
      await inContext(app, { role: "system" }, (c) =>
        expectSqlState(c.query(`DELETE FROM "Tenant" WHERE "id" = $1`, [seed.a.id]), "42501"),
      );
    });

    it("el contexto de tenant plano sigue sin poder cambiar status ni otras columnas protegidas", async () => {
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(
          c.query(`UPDATE "Tenant" SET "status" = 'blocked' WHERE "id" = $1`, [seed.a.id]),
          "42501",
        ),
      );
      for (const [column, value] of PROTECTED_COLUMNS.filter(
        ([name]) => !["legalName", "cuit", "brokerLicense"].includes(name),
      )) {
        await inContext(app, { tenantId: seed.a.id }, (c) =>
          expectSqlState(
            c.query(`UPDATE "Tenant" SET "${column}" = ${value} WHERE "id" = $1`, [seed.a.id]),
            "42501",
          ),
        );
      }
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const updated = await c.query(
          `UPDATE "Tenant" SET "legalName" = 'A SA', "cuit" = '20-1', "brokerLicense" = 'L1' WHERE "id" = $1`,
          [seed.a.id],
        );
        expect(updated.rowCount).toBe(1);
      });
    });

    it("un tenant plano no usa la politica de system aunque app.tenant_id coincida", async () => {
      // Con app.role vacio la politica system_update no aplica: otro tenant no se actualiza.
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const updated = await c.query(`UPDATE "Tenant" SET "legalName" = 'x' WHERE "id" = $1`, [
          seed.b.id,
        ]);
        expect(updated.rowCount).toBe(0);
      });
    });

    it("el superadmin conserva todo: columnas, status, INSERT", async () => {
      await inContext(app, { role: "superadmin" }, async (c) => {
        for (const [column, value] of PROTECTED_COLUMNS.filter(([name]) => name !== "id")) {
          const updated = await c.query(
            `UPDATE "Tenant" SET "${column}" = ${value} WHERE "id" = $1`,
            [seed.a.id],
          );
          expect(updated.rowCount, column).toBe(1);
        }
        const status = await c.query(`UPDATE "Tenant" SET "status" = 'blocked' WHERE "id" = $1`, [
          seed.a.id,
        ]);
        expect(status.rowCount).toBe(1);
        const created = await c.query(
          `INSERT INTO "Tenant" ("slug","timezone") VALUES ('nuevo-sa','America/Sao_Paulo') RETURNING "id"`,
        );
        expect(created.rowCount).toBe(1);
      });
    });

    it("system sigue sin ver User, RefreshToken, Invitation ni PasswordResetToken", async () => {
      await inContext(app, { role: "system" }, async (c) => {
        for (const table of ["User", "RefreshToken", "Invitation", "PasswordResetToken"]) {
          expect(await countRows(c, table), table).toBe(0);
        }
      });
    });
  });
});
