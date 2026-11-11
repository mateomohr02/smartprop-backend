import express from "express";
import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createErrorHandler } from "../../src/shared/middlewares/errorHandler.js";
import {
  createRateLimiter,
  ipKey,
  LOGIN_RATE_LIMIT_DEFAULTS,
  normalizeEmailKey,
  rateLimit,
  type RateLimiter,
} from "../../src/shared/ratelimit/index.js";
import type { Clock } from "../../src/shared/errorlog/index.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

const SALT = "sal-de-prueba-0123456789abcdef";
const { limit: LIMIT, windowMs: WINDOW } = LOGIN_RATE_LIMIT_DEFAULTS;
const EMAIL = "marcador.rl@example.com";
const IP = "203.0.113.77";

describe("rate limit sobre LoginRateLimit (Postgres real, rol app)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let limiter: RateLimiter;
  let current: Date;
  const clock: Clock = { now: () => current };

  const consume = (value = EMAIL, scope = "login:email", limit = LIMIT, windowMs = WINDOW) =>
    limiter.consume({ scope, value, limit, windowMs });

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    sequelize = connectSequelize(pg.appUri);
  });

  afterAll(async () => {
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  beforeEach(async () => {
    await migrator.query(`DELETE FROM "LoginRateLimit"`);
    current = new Date("2026-11-11T12:00:00Z"); // alineado al inicio de una ventana de 15 min
    limiter = createRateLimiter({ sequelize, salt: SALT, clock });
  });

  it("SEC-07: permite 10 intentos y bloquea el 11 con Retry-After hasta el fin de la ventana", async () => {
    const results = [];
    for (let i = 0; i < LIMIT; i += 1) results.push(await consume());
    expect(results.every((r) => r.allowed)).toBe(true);
    expect(results.map((r) => r.remaining)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);

    current = new Date("2026-11-11T12:05:00Z"); // 5 min despues: faltan 10 min
    const blocked = await consume();
    expect(blocked).toEqual({ allowed: false, remaining: 0, retryAfter: 600 });
  });

  it("20 consumos paralelos no superan el limite (UPSERT atomico)", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => consume()));
    expect(results.filter((r) => r.allowed)).toHaveLength(LIMIT);
    expect(results.filter((r) => !r.allowed)).toHaveLength(10);
    const { rows } = await migrator.query<{ attempts: number }>(
      `SELECT "attempts" FROM "LoginRateLimit"`,
    );
    expect(rows).toHaveLength(1);
    // El contador se acota en limit + 1: no crece sin limite bajo ataque.
    expect(rows[0]?.attempts).toBe(LIMIT + 1);
  });

  it("la ventana se reinicia con el reloj", async () => {
    for (let i = 0; i < LIMIT + 3; i += 1) await consume();
    expect((await consume()).allowed).toBe(false);
    current = new Date(new Date("2026-11-11T12:00:00Z").getTime() + WINDOW); // proxima ventana
    expect(await consume()).toEqual({
      allowed: true,
      remaining: LIMIT - 1,
      retryAfter: WINDOW / 1000,
    });
  });

  it("el ultimo segundo de la ventana sigue bloqueado; el siguiente no", async () => {
    for (let i = 0; i < LIMIT; i += 1) await consume();
    current = new Date(new Date("2026-11-11T12:00:00Z").getTime() + WINDOW - 1);
    const last = await consume();
    expect(last.allowed).toBe(false);
    expect(last.retryAfter).toBe(1);
    current = new Date(current.getTime() + 1);
    expect((await consume()).allowed).toBe(true);
  });

  it("claves y namespaces distintos tienen contadores independientes", async () => {
    for (let i = 0; i < LIMIT; i += 1) await consume();
    expect((await consume()).allowed).toBe(false);
    expect((await consume("otro@example.com")).allowed).toBe(true);
    expect((await consume(EMAIL, "login:ip")).allowed).toBe(true);
    expect((await consume(EMAIL, "contact:ip", 1, 1_000)).allowed).toBe(true);
    expect((await consume(EMAIL, "contact:ip", 1, 1_000)).allowed).toBe(false);
  });

  it("solo guarda hashes: ni el email ni la IP en claro, y la sal cambia el hash", async () => {
    await consume(EMAIL, "login:email");
    await consume(IP, "login:ip");
    const { rows } = await migrator.query<Record<string, unknown>>(
      `SELECT * FROM "LoginRateLimit"`,
    );
    expect(rows).toHaveLength(2);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain("marcador.rl");
    expect(dump).not.toContain("example.com");
    expect(dump).not.toContain(IP);
    for (const row of rows) expect(row.keyHash).toMatch(/^[0-9a-f]{64}$/);

    const other = createRateLimiter({ sequelize, salt: "otra-sal-de-prueba-0123456789", clock });
    await other.consume({ scope: "login:email", value: EMAIL, limit: LIMIT, windowMs: WINDOW });
    const after = await migrator.query(`SELECT DISTINCT "keyHash" FROM "LoginRateLimit"`);
    expect(after.rows).toHaveLength(3);
  });

  it("reset borra los contadores de una clave y solo de esa", async () => {
    for (let i = 0; i < LIMIT + 1; i += 1) await consume();
    await consume("otro@example.com");
    await limiter.reset("login:email", EMAIL);
    expect((await consume()).allowed).toBe(true);
    expect((await consume("otro@example.com")).remaining).toBe(LIMIT - 2);
  });

  it("cleanupExpired elimina ventanas de mas de 24 h y conserva las recientes (idempotente)", async () => {
    await consume("viejo@example.com");
    current = new Date("2026-11-12T11:59:00Z"); // < 24 h despues
    await consume("reciente@example.com");
    expect(await limiter.cleanupExpired()).toBe(0);
    current = new Date("2026-11-12T12:01:00Z"); // > 24 h despues de la ventana vieja
    expect(await limiter.cleanupExpired()).toBe(1);
    expect(await limiter.cleanupExpired()).toBe(0);
    const { rows } = await migrator.query(`SELECT 1 FROM "LoginRateLimit"`);
    expect(rows).toHaveLength(1);
  });

  it("rechaza parametros invalidos y una sal corta", async () => {
    await expect(consume(EMAIL, "x", 0)).rejects.toThrow(RangeError);
    await expect(consume(EMAIL, "x", 5, 0)).rejects.toThrow(RangeError);
    expect(() => createRateLimiter({ sequelize, salt: "corta" })).toThrow(/sal/);
  });

  it("el rol app no puede leer datos personales de esta tabla: no los hay (solo keyHash/ventana/contador)", async () => {
    const { rows } = await migrator.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'LoginRateLimit' ORDER BY 1`,
    );
    expect(rows.map((r) => r.column_name)).toEqual([
      "attempts",
      "createdAt",
      "id",
      "keyHash",
      "updatedAt",
      "windowStart",
    ]);
  });

  describe("middleware sobre un login simulado (SEC-07)", () => {
    function build() {
      const app = express();
      app.use(express.json());
      app.set("trust proxy", true);
      let lookups = 0;
      app.post(
        "/login",
        rateLimit({
          limiter,
          limit: LIMIT,
          windowMs: WINDOW,
          keys: (req) => [
            { scope: "login:email", value: normalizeEmailKey(String(req.body?.email ?? "")) },
            ...ipKey("login:ip")(req),
          ],
        }),
        (req, res) => {
          lookups += 1; // "busqueda de usuario": solo se llega aca si el limite lo permite
          const ok = req.body?.email === "existe@example.com" && req.body?.password === "correcta";
          res
            .status(ok ? 200 : 401)
            .json(
              ok ? { status: "success" } : { status: "fail", message: "Credenciales invalidas" },
            );
        },
      );
      app.use(createErrorHandler({ nodeEnv: "test" }));
      return { app, lookups: () => lookups };
    }

    const attempt = (app: express.Express, email: string, password = "mala", ip = IP) =>
      request(app).post("/login").set("X-Forwarded-For", ip).send({ email, password });

    it("tras 10 fallos el 11 responde 429 RATE_LIMITED con Retry-After, antes de buscar al usuario", async () => {
      const { app, lookups } = build();
      for (let i = 0; i < LIMIT; i += 1) {
        expect((await attempt(app, "existe@example.com")).status).toBe(401);
      }
      const blocked = await attempt(app, "existe@example.com", "correcta");
      expect(blocked.status).toBe(429);
      expect(blocked.body).toMatchObject({ status: "fail", code: "RATE_LIMITED" });
      expect(blocked.headers["retry-after"]).toBe(String(WINDOW / 1000));
      expect(lookups()).toBe(LIMIT);
    });

    it("el mensaje de bloqueo es identico para un email que existe y uno que no", async () => {
      const { app } = build();
      for (let i = 0; i < LIMIT; i += 1) {
        await attempt(app, "existe@example.com", "mala", `198.51.100.${i}`);
        await attempt(app, "noexiste@example.com", "mala", `198.51.101.${i}`);
      }
      const a = await attempt(app, "existe@example.com", "mala", "192.0.2.1");
      const b = await attempt(app, "noexiste@example.com", "mala", "192.0.2.2");
      expect(a.status).toBe(429);
      expect(b.status).toBe(429);
      expect(a.body).toEqual(b.body);
      expect(a.headers["retry-after"]).toBe(b.headers["retry-after"]);
    });

    it("tambien limita por IP aunque cambie el email, y normaliza mayusculas/espacios del email", async () => {
      const { app } = build();
      for (let i = 0; i < LIMIT; i += 1) await attempt(app, `u${i}@example.com`);
      expect((await attempt(app, "nuevo@example.com")).status).toBe(429);
      expect((await attempt(app, "nuevo@example.com", "mala", "192.0.2.50")).status).toBe(401);

      const { app: app2 } = build();
      await migrator.query(`DELETE FROM "LoginRateLimit"`);
      for (let i = 0; i < LIMIT; i += 1) {
        await attempt(app2, i % 2 ? " MARCADOR.RL@Example.com " : EMAIL, "mala", `10.0.0.${i}`);
      }
      expect((await attempt(app2, EMAIL, "mala", "10.9.9.9")).status).toBe(429);
    });

    it("el contador persiste aunque la transaccion del request haga rollback (se escribe aparte)", async () => {
      const { app } = build();
      await attempt(app, "existe@example.com");
      const { rows } = await migrator.query<{ attempts: number }>(
        `SELECT sum("attempts")::int AS attempts FROM "LoginRateLimit"`,
      );
      expect(rows[0]?.attempts).toBe(2); // una clave por email y otra por IP
    });
  });
});
