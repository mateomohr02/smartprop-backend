import express from "express";
import type { Client } from "pg";
import { pino } from "pino";
import type { Sequelize } from "sequelize";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { initModels } from "../../src/db/models/index.js";
import { AppError } from "../../src/shared/errors/AppError.js";
import { createErrorLogService } from "../../src/shared/errorlog/index.js";
import { createTenantTransactionMiddleware } from "../../src/shared/tenancy/index.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

/** Datos de prueba marcados (ficticios). Si alguno aparece en una salida, el filtro fallo (SEC-08). */
const MARKERS = {
  email: "sec08.marcador@example.com",
  emailLocal: "sec08.marcador",
  phone: "+54 9 351 555 0188",
  phoneDigits: "3515550188",
  password: "Sec08Clave#7731",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWMwOCJ9.c2VjMDhmaXJtYWRlcHJ1ZWJh",
  hex: "5d41402abc4b2a76b9719d911017c5925d41402abc4b2a76b9719d911017c592",
  cuit: "20-12345678-9",
  // Datos que los errores de JSON.parse y de Postgres repiten en su mensaje.
  name: "Sec08 Marcador Perez",
  street: "Sec08CalleFalsa",
  secretWords: "sec08 palabra suelta",
};
const FORBIDDEN = [
  MARKERS.emailLocal,
  MARKERS.email,
  MARKERS.phone,
  MARKERS.phoneDigits,
  MARKERS.password,
  MARKERS.jwt,
  "eyJhbGciOi",
  MARKERS.hex,
  MARKERS.cuit,
  MARKERS.name,
  "Marcador Perez",
  MARKERS.street,
  "palabra suelta",
];

function leaks(output: string): string[] {
  return FORBIDDEN.filter((marker) => output.includes(marker));
}

describe("SEC-08 · ningun log, ErrorLog ni respuesta contiene datos personales marcados", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let seed: SeedResult;
  const logLines: string[] = [];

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

  it("errores 5xx provocados con datos marcados en mensaje, stack, ruta, query, body y cabeceras", async () => {
    const logger = pino({ level: "trace" }, { write: (line: string) => void logLines.push(line) });
    const errorLog = createErrorLogService({ sequelize, logger });
    const responses: string[] = [];

    const app = createApp({
      // `createApp` rechaza `registerRoutes` en produccion; el manejador de errores trata "test" igual
      // que produccion (solo "development" expone el stack).
      env: { NODE_ENV: "test", CORS_ORIGINS: [] },
      logger,
      errorLog,
      registerRoutes: (server) => {
        const tenant = express.Router();
        tenant.use(
          createTenantTransactionMiddleware({
            sequelize,
            resolveActor: (req) => {
              const id = req.header("x-test-tenant");
              return id ? { kind: "tenant", tenantId: id } : undefined;
            },
          }),
        );
        tenant.post("/echo/:value", (req) => {
          throw new Error(
            `fallo con ${MARKERS.email}, tel ${MARKERS.phone}, password=${MARKERS.password} body=${JSON.stringify(req.body)}`,
          );
        });
        tenant.get("/token", () => {
          throw new TypeError(`token ${MARKERS.jwt} hex ${MARKERS.hex} cuit ${MARKERS.cuit}`);
        });
        tenant.get("/app5xx", () => {
          throw new AppError(`interno ${MARKERS.email}`, 502, [
            { field: "x", message: MARKERS.password },
          ]);
        });
        tenant.get("/db", async () => {
          // Error real de Postgres: el detalle repite el valor duplicado (el email marcado).
          await sequelize.query(
            `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
             VALUES ($1,'agent',$2,$2,'X','h'),($1,'agent',$2,$2,'Y','h')`,
            { bind: [seed.a.id, MARKERS.email] },
          );
        });
        // Errores de JSON.parse de V8 (repiten el dato) y contrasena con espacios.
        tenant.get("/json", () => {
          JSON.parse(MARKERS.name);
        });
        tenant.get("/json-quoted", () => {
          JSON.parse(`{"calle": "${MARKERS.street}" x}`);
        });
        tenant.get("/secret-words", () => {
          throw new Error(`login fallo password=${MARKERS.secretWords}`);
        });
        server.use("/t", tenant);
        // Sin contexto de tenant: queda como evento global.
        server.get("/global", () => {
          throw new Error(`global ${MARKERS.email} ${MARKERS.phoneDigits}`);
        });
      },
    });

    const send = async (req: request.Test) => {
      const res = await req;
      responses.push(JSON.stringify({ status: res.status, body: res.body, headers: res.headers }));
      return res;
    };

    const headers = {
      "x-test-tenant": seed.a.id,
      Authorization: `Bearer ${MARKERS.jwt}`,
      Cookie: `session=${MARKERS.hex}`,
    };
    const query = `email=${MARKERS.email}&phone=${encodeURIComponent(MARKERS.phone)}&password=${MARKERS.password}&token=${MARKERS.hex}`;

    const echo = await send(
      request(app)
        .post(`/t/echo/${encodeURIComponent(MARKERS.email)}?${query}`)
        .set(headers)
        .send({ email: MARKERS.email, password: MARKERS.password, phone: MARKERS.phone }),
    );
    expect(echo.status).toBe(500);
    for (const path of [
      "/t/token",
      "/t/app5xx",
      "/t/db",
      "/t/json",
      "/t/json-quoted",
      "/t/secret-words",
    ]) {
      expect(
        (await send(request(app).get(`${path}?${query}`).set(headers))).status,
      ).toBeGreaterThanOrEqual(500);
    }
    expect((await send(request(app).get(`/global?${query}`).set(headers))).status).toBe(500);

    // 1. Respuestas
    expect(leaks(responses.join("\n"))).toEqual([]);

    // 2. ErrorLog completo (todas las columnas, de todos los tenants y las filas globales)
    // El registro se escribe en segundo plano (la respuesta no lo espera): se espera a las 8 filas.
    await vi.waitFor(async () => {
      const { rows } = await migrator.query(`SELECT * FROM "ErrorLog" WHERE "route" IS NOT NULL`);
      expect(rows.length).toBeGreaterThanOrEqual(8);
    });
    const { rows } = await migrator.query(`SELECT * FROM "ErrorLog"`);
    const recorded = rows.filter((r) => r.errorType !== "Error" || r.route !== null);
    expect(leaks(JSON.stringify(rows))).toEqual([]);
    // Sigue habiendo informacion util: tipo y ruta con patron.
    const routes = recorded.map((r) => r.route);
    expect(routes).toEqual(
      expect.arrayContaining([
        "/t/echo/:value",
        "/t/token",
        "/t/json",
        "/t/secret-words",
        "/global",
      ]),
    );

    // 3. Logs de pino (acceso y errores)
    expect(logLines.length).toBeGreaterThan(0);
    expect(leaks(logLines.join("\n"))).toEqual([]);
  });

  it("AuditLog y OutboxJob no reciben datos de este flujo (nada que filtrar) y no contienen marcadores", async () => {
    const audit = await migrator.query(`SELECT * FROM "AuditLog"`);
    const outbox = await migrator.query(`SELECT * FROM "OutboxJob"`);
    expect(leaks(JSON.stringify(audit.rows))).toEqual([]);
    expect(leaks(JSON.stringify(outbox.rows))).toEqual([]);
  });
});
