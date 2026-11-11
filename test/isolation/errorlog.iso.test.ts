import express from "express";
import type { Client } from "pg";
import { pino } from "pino";
import type { Sequelize } from "sequelize";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initModels } from "../../src/db/models/index.js";
import { createErrorLogService } from "../../src/shared/errorlog/index.js";
import { createErrorHandler } from "../../src/shared/middlewares/errorHandler.js";
import { createTenantTransactionMiddleware } from "../../src/shared/tenancy/index.js";
import { inContext } from "../../test-utils/db-context.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

interface Row {
  tenantId: string | null;
  count: number;
  errorType: string;
}

describe("aislamiento · ErrorLog (registro nativo, rol app)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let app: Client;
  let sequelize: Sequelize;
  let seed: SeedResult;

  const service = () => createErrorLogService({ sequelize, logger: pino({ level: "silent" }) });
  const base = {
    source: "api" as const,
    errorType: "IsolationError",
    message: "fallo",
    stack: "E\n    at f (/app/src/x.ts:1:1)",
    route: "/leads/1",
    method: "GET",
  };

  const visible = (tenantId: string) =>
    inContext(app, { tenantId }, async (client) => {
      const { rows } = await client.query<Row>(
        `SELECT "tenantId","count","errorType" FROM "ErrorLog" WHERE "errorType" = 'IsolationError'`,
      );
      return rows;
    });

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    sequelize = connectSequelize(pg.appUri);
    initModels(sequelize);
    seed = await seedTwoTenants(migrator);
  });

  afterAll(async () => {
    await sequelize?.close();
    await app?.end();
    await migrator?.end();
    await pg?.stop();
  });

  it("el mismo error en A y en B son filas separadas con contadores independientes", async () => {
    const svc = service();
    await svc.recordError({ ...base, tenantId: seed.a.id });
    await svc.recordError({ ...base, tenantId: seed.a.id });
    await svc.recordError({ ...base, tenantId: seed.a.id });
    await svc.recordError({ ...base, tenantId: seed.b.id });

    expect(await visible(seed.a.id)).toEqual([
      { tenantId: seed.a.id, count: 3, errorType: "IsolationError" },
    ]);
    expect(await visible(seed.b.id)).toEqual([
      { tenantId: seed.b.id, count: 1, errorType: "IsolationError" },
    ]);
  });

  it("un tenant no ve los errores de otro ni los eventos globales", async () => {
    await service().recordError({ ...base, errorType: "IsolationError", route: "/global" });
    const global = await migrator.query(
      `SELECT 1 FROM "ErrorLog" WHERE "tenantId" IS NULL AND "errorType" = 'IsolationError'`,
    );
    expect(global.rows).toHaveLength(1);
    for (const tenantId of [seed.a.id, seed.b.id]) {
      const rows = await visible(tenantId);
      expect(rows.every((row) => row.tenantId === tenantId)).toBe(true);
    }
  });

  it("A no puede modificar ni contar sobre las filas de B (RLS)", async () => {
    await inContext(app, { tenantId: seed.a.id }, async (client) => {
      const upd = await client.query(`UPDATE "ErrorLog" SET "count" = 999 WHERE "tenantId" = $1`, [
        seed.b.id,
      ]);
      expect(upd.rowCount).toBe(0);
      const del = await client.query(`DELETE FROM "ErrorLog" WHERE "tenantId" = $1`, [seed.b.id]);
      expect(del.rowCount).toBe(0);
    });
    expect((await visible(seed.b.id))[0]?.count).toBe(1);
  });

  it("el rol system solo inserta eventos globales: no lee ni modifica ErrorLog de ningun tenant", async () => {
    await inContext(app, { role: "system" }, async (client) => {
      expect((await client.query(`SELECT 1 FROM "ErrorLog"`)).rowCount).toBe(0);
      expect((await client.query(`UPDATE "ErrorLog" SET "count" = 5`)).rowCount).toBe(0);
    });
  });

  it("el tenant del registro sale del contexto del request, nunca de headers ni body", async () => {
    const server = express();
    server.use(express.json());
    server.use(
      createTenantTransactionMiddleware({
        sequelize,
        // Sesion simulada: el actor autenticado es siempre A.
        resolveActor: () => ({ kind: "tenant", tenantId: seed.a.id }),
      }),
    );
    server.post("/leads/:id/spoof", () => {
      throw new RangeError("fallo de spoof");
    });
    server.use(createErrorHandler({ nodeEnv: "production", errorLog: service() }));

    const res = await request(server)
      .post("/leads/1/spoof")
      .set("X-Tenant-Id", seed.b.id)
      .send({ tenantId: seed.b.id });
    expect(res.status).toBe(500);

    // El registro se escribe en segundo plano (la respuesta no lo espera).
    await vi.waitFor(async () => {
      const { rows } = await migrator.query<Row>(
        `SELECT "tenantId","count","errorType" FROM "ErrorLog" WHERE "errorType" = 'RangeError'`,
      );
      expect(rows).toEqual([{ tenantId: seed.a.id, count: 1, errorType: "RangeError" }]);
    });
  });
});
