import express from "express";
import type { Client } from "pg";
import { pino } from "pino";
import type { Sequelize } from "sequelize";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { initModels } from "../../src/db/models/index.js";
import { AppError } from "../../src/shared/errors/AppError.js";
import {
  createErrorLogService,
  DEFAULT_ALERT_INTERVAL_MS,
  type Clock,
  type RecordErrorInput,
} from "../../src/shared/errorlog/index.js";
import { createErrorHandler } from "../../src/shared/middlewares/errorHandler.js";
import { createTenantTransactionMiddleware } from "../../src/shared/tenancy/index.js";
import { inContext } from "../../test-utils/db-context.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

const HOUR = DEFAULT_ALERT_INTERVAL_MS;

interface ErrorRow {
  id: string;
  fingerprint: string;
  tenantId: string | null;
  count: number;
  status: string;
  message: string;
  stack: string | null;
  route: string | null;
  lastAlertedAt: Date | null;
  lastSeenAt: Date;
  firstSeenAt: Date;
}

describe("ErrorLog · servicio de registro (Postgres real, rol app)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let seed: SeedResult;
  let current = new Date("2026-11-11T12:00:00Z");
  const clock: Clock = { now: () => current };
  const logger = pino({ level: "silent" });

  const service = () => createErrorLogService({ sequelize, clock, logger });

  const input = (over: Partial<RecordErrorInput> = {}): RecordErrorInput => ({
    source: "api",
    errorType: "TypeError",
    message: "algo fallo",
    stack: "TypeError: algo fallo\n    at LeadService.create (/app/src/lead.service.ts:10:5)",
    route: "/leads/42",
    method: "post",
    ...over,
  });

  /** Lee como `migrator` (ve todo): el tenant visible en cada caso se prueba en la suite de aislamiento. */
  async function rows(where = "true", params: unknown[] = []): Promise<ErrorRow[]> {
    const result = await migrator.query<ErrorRow>(
      `SELECT * FROM "ErrorLog" WHERE ${where} ORDER BY "createdAt"`,
      params,
    );
    return result.rows;
  }

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    sequelize = connectSequelize(pg.appUri);
    initModels(sequelize);
    seed = await seedTwoTenants(migrator);
  });

  afterAll(async () => {
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  describe("con tenant", () => {
    it("registra dentro del contexto del tenant, con ruta normalizada y datos limpios", async () => {
      const result = await service().recordError(
        input({
          tenantId: seed.a.id,
          message: "fallo para marcador.uno@example.com",
          route: `/leads/42?email=marcador.uno@example.com`,
        }),
      );
      expect(result).toEqual({ recorded: true, shouldAlert: true });
      const [row] = await rows(`"tenantId" = $1 AND "errorType" = 'TypeError'`, [seed.a.id]);
      expect(row).toMatchObject({
        tenantId: seed.a.id,
        count: 1,
        status: "open",
        route: "/leads/:id",
      });
      expect(row?.message).not.toContain("marcador.uno");
      expect(row?.lastAlertedAt?.toISOString()).toBe(current.toISOString());
      expect(row?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    });

    it("la reincidencia incrementa el contador sin excepcion ni filas nuevas, y no vuelve a avisar", async () => {
      current = new Date("2026-11-11T12:10:00Z");
      const result = await service().recordError(input({ tenantId: seed.a.id }));
      expect(result).toEqual({ recorded: true, shouldAlert: false });
      const all = await rows(`"tenantId" = $1 AND "errorType" = 'TypeError'`, [seed.a.id]);
      expect(all).toHaveLength(1);
      expect(all[0]?.count).toBe(2);
      expect(all[0]?.lastSeenAt.toISOString()).toBe(current.toISOString());
      expect(all[0]?.firstSeenAt.toISOString()).toBe("2026-11-11T12:00:00.000Z");
    });

    it("un error resuelto que reaparece se reabre y avisa solo si paso la hora desde el ultimo aviso", async () => {
      const svc = service();
      await migrator.query(
        `UPDATE "ErrorLog" SET "status" = 'resolved' WHERE "tenantId" = $1 AND "errorType" = 'TypeError'`,
        [seed.a.id],
      );
      current = new Date("2026-11-11T12:30:00Z"); // 30 min despues del aviso inicial
      expect(await svc.recordError(input({ tenantId: seed.a.id }))).toEqual({
        recorded: true,
        shouldAlert: false,
      });
      expect(
        (await rows(`"tenantId" = $1 AND "errorType" = 'TypeError'`, [seed.a.id]))[0],
      ).toMatchObject({
        status: "open",
        count: 3,
      });

      await migrator.query(
        `UPDATE "ErrorLog" SET "status" = 'resolved' WHERE "tenantId" = $1 AND "errorType" = 'TypeError'`,
        [seed.a.id],
      );
      current = new Date(new Date("2026-11-11T12:00:00Z").getTime() + HOUR + 1);
      expect(await svc.recordError(input({ tenantId: seed.a.id }))).toEqual({
        recorded: true,
        shouldAlert: true,
      });
      const [row] = await rows(`"tenantId" = $1 AND "errorType" = 'TypeError'`, [seed.a.id]);
      expect(row?.count).toBe(4);
      expect(row?.lastAlertedAt?.toISOString()).toBe(current.toISOString());
    });

    it("errores distintos (otro tipo, otro frame, otra ruta) son filas distintas", async () => {
      const svc = service();
      await svc.recordError(input({ tenantId: seed.a.id, errorType: "RangeError" }));
      await svc.recordError(input({ tenantId: seed.a.id, route: "/properties/1" }));
      await svc.recordError(
        input({ tenantId: seed.a.id, stack: "E\n    at other (/app/src/other.ts:1:1)" }),
      );
      expect(await rows(`"tenantId" = $1`, [seed.a.id])).toHaveLength(5); // sembrada + TypeError + 3 variantes
    });

    it("20 registros concurrentes del mismo error dan una sola fila y contador exacto", async () => {
      const svc = service();
      const before = await rows(`"tenantId" = $1`, [seed.b.id]);
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          svc.recordError(input({ tenantId: seed.b.id, errorType: "ConcurrentError" })),
        ),
      );
      expect(results.every((r) => r.recorded)).toBe(true);
      expect(results.filter((r) => r.shouldAlert)).toHaveLength(1);
      const mine = (await rows(`"tenantId" = $1`, [seed.b.id])).filter(
        (r) => !before.some((b) => b.id === r.id),
      );
      expect(mine).toHaveLength(1);
      expect(mine[0]?.count).toBe(20);
    });
  });

  describe("sin tenant (evento global, rol system)", () => {
    it("inserta sin tenant y la repeticion se resuelve sin excepcion ni actualizar la fila", async () => {
      const svc = service();
      const first = await svc.recordError(input({ errorType: "GlobalError", route: "/boot" }));
      expect(first).toEqual({ recorded: true, shouldAlert: true });
      const second = await svc.recordError(input({ errorType: "GlobalError", route: "/boot" }));
      expect(second).toEqual({ recorded: true, shouldAlert: false });
      const global = await rows(`"tenantId" IS NULL AND "errorType" = 'GlobalError'`);
      expect(global).toHaveLength(1);
      expect(global[0]?.count).toBe(1);
    });

    it("20 inserciones globales concurrentes: una fila, ninguna excepcion, un solo aviso", async () => {
      const svc = service();
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          svc.recordError(input({ errorType: "GlobalRace", route: "/race" })),
        ),
      );
      expect(results.every((r) => r.recorded)).toBe(true);
      expect(results.filter((r) => r.shouldAlert)).toHaveLength(1);
      expect(await rows(`"tenantId" IS NULL AND "errorType" = 'GlobalRace'`)).toHaveLength(1);
    });

    it("el rol system no puede leer ErrorLog (solo inserta)", async () => {
      const app = await pg.connect("app");
      try {
        const count = await inContext(app, { role: "system" }, async (client) => {
          const { rows: found } = await client.query(`SELECT 1 FROM "ErrorLog"`);
          return found.length;
        });
        expect(count).toBe(0);
      } finally {
        await app.end();
      }
    });
  });

  describe("nunca lanza", () => {
    it("un tenant inexistente (violacion de FK) devuelve recorded=false", async () => {
      const result = await service().recordError(
        input({ tenantId: "00000000-0000-4000-8000-00000000dead" }),
      );
      expect(result).toEqual({ recorded: false, shouldAlert: false });
    });

    it("una base caida devuelve recorded=false sin lanzar", async () => {
      const dead = connectSequelize(pg.appUri);
      await dead.close();
      const result = await createErrorLogService({ sequelize: dead, clock, logger }).recordError(
        input({ tenantId: seed.a.id }),
      );
      expect(result).toEqual({ recorded: false, shouldAlert: false });
    });

    it("tenantId o userId que no son UUID se ignoran (el error se registra como global/sin usuario)", async () => {
      const result = await service().recordError(
        input({ tenantId: "no-es-uuid", userId: "x", errorType: "BadIds", route: "/bad" }),
      );
      expect(result.recorded).toBe(true);
      const [row] = await rows(`"errorType" = 'BadIds'`);
      expect(row?.tenantId).toBeNull();
    });
  });

  describe("errorHandler + ErrorLog en una request real", () => {
    it("un 5xx dentro de un contexto de tenant se registra aunque la transaccion del request haga rollback", async () => {
      const app = express();
      app.use(
        createTenantTransactionMiddleware({
          sequelize,
          resolveActor: (req) => {
            const tenantId = req.header("x-test-tenant");
            return tenantId ? { kind: "tenant", tenantId } : undefined;
          },
        }),
      );
      app.get("/leads/:id/crash", () => {
        throw new Error("fallo con datos marcador.dos@example.com");
      });
      app.get("/denied", () => {
        throw new AppError("Prohibido", 403);
      });
      app.use(createErrorHandler({ nodeEnv: "production", errorLog: service() }));

      const res = await request(app)
        .get("/leads/9f86d081-884c-4d65-9a2f-eaa0c55ad015/crash")
        .set("x-test-tenant", seed.a.id);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ status: "error", message: "Error interno del servidor" });

      // La respuesta no espera a la escritura: se espera a que aparezca la fila.
      const crashRows = async (tenantId: string) =>
        (await rows(`"tenantId" = $1`, [tenantId])).filter((r) => r.route === "/leads/:id/crash");
      await vi.waitFor(async () => expect(await crashRows(seed.a.id)).toHaveLength(1));
      const logged = await crashRows(seed.a.id);
      expect(logged[0]?.message).not.toContain("marcador.dos");

      // Un 4xx no se registra.
      const before = (await rows()).length;
      await request(app).get("/denied").set("x-test-tenant", seed.a.id);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await rows()).length).toBe(before);
    });

    it("un error real de Postgres (uuid invalido) guarda solo SQLSTATE, tabla y columna, nunca el valor", async () => {
      const app = express();
      app.use(
        createTenantTransactionMiddleware({
          sequelize,
          resolveActor: (req) => {
            const tenantId = req.header("x-test-tenant");
            return tenantId ? { kind: "tenant", tenantId } : undefined;
          },
        }),
      );
      app.get("/db-crash", async (_req, _res, next) => {
        try {
          await sequelize.query("SELECT $1::uuid", { bind: ["juan.perez.marcador@example.com"] });
        } catch (error) {
          next(error);
        }
      });
      app.use(createErrorHandler({ nodeEnv: "production", errorLog: service() }));

      const res = await request(app).get("/db-crash").set("x-test-tenant", seed.a.id);
      expect(res.status).toBe(500);
      const crash = async () =>
        (await rows(`"tenantId" = $1`, [seed.a.id])).filter((r) => r.route === "/db-crash");
      await vi.waitFor(async () => expect(await crash()).toHaveLength(1));
      const [row] = await crash();
      expect(row?.message).toBe("database error SQLSTATE 22P02");
      expect(JSON.stringify(row)).not.toMatch(/juan|marcador/);
    });

    it("atribuye cada 5xx a SU tenant: el mismo endpoint en A y en B deja una fila en cada uno", async () => {
      const app = express();
      app.use(
        createTenantTransactionMiddleware({
          sequelize,
          resolveActor: (req) => {
            const tenantId = req.header("x-test-tenant");
            return tenantId ? { kind: "tenant", tenantId } : undefined;
          },
        }),
      );
      app.get("/props/:id/crash", () => {
        throw new Error("fallo");
      });
      app.use(createErrorHandler({ nodeEnv: "production", errorLog: service() }));

      for (const tenant of [seed.a, seed.b]) {
        const res = await request(app)
          .get("/props/9f86d081-884c-4d65-9a2f-eaa0c55ad015/crash")
          .set("x-test-tenant", tenant.id);
        expect(res.status).toBe(500);
      }
      const forTenant = async (tenantId: string) =>
        (await rows(`"tenantId" = $1`, [tenantId])).filter((r) => r.route === "/props/:id/crash");
      await vi.waitFor(async () => {
        expect(await forTenant(seed.a.id)).toHaveLength(1);
        expect(await forTenant(seed.b.id)).toHaveLength(1);
      });
      // Ninguna fila sin tenant: el contexto del request se uso para atribuir.
      expect(
        (await rows(`"tenantId" IS NULL`)).filter((r) => r.route === "/props/:id/crash"),
      ).toHaveLength(0);
    });
  });
});
