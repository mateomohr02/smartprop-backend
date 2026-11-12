import express from "express";
import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createRateLimitRepository,
  PERSISTENT_WINDOW_START,
} from "../../src/db/repositories/rate-limit.repository.js";
import { createErrorHandler } from "../../src/shared/middlewares/errorHandler.js";
import {
  createRateLimiter,
  hashRateLimitKey,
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

  const at = (iso: string): void => {
    current = new Date(iso);
  };
  const T_START = new Date("2026-11-11T12:00:00Z").getTime();

  it("SEC-07: permite 10 intentos y bloquea el 11 con el Retry-After exacto de la ventana deslizante", async () => {
    const results = [];
    for (let i = 0; i < LIMIT; i += 1) results.push(await consume());
    expect(results.every((r) => r.allowed)).toBe(true);
    expect(results.map((r) => r.remaining)).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);

    // 5 min despues: el 11.o rechaza. Con el contador saturado en la ventana actual la espera llega a la
    // ventana siguiente (600 s) mas los 164 s que tarda en bajar el peso de los 11 acumulados (D21.2).
    at("2026-11-11T12:05:00Z");
    const blocked = await consume();
    expect(blocked).toEqual({ allowed: false, remaining: 0, retryAfter: 764 });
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

  it("20 consumos paralelos con la ventana anterior llena: entran solo los que caben en el peso", async () => {
    for (let i = 0; i < LIMIT; i += 1) await consume(); // ventana 0 llena
    at("2026-11-11T12:15:00Z"); // inicio de la ventana 1: la anterior pesa entera
    expect((await consume()).allowed).toBe(false);
    at("2026-11-11T12:22:30Z"); // mitad de la ventana: la anterior pesa 5
    const results = await Promise.all(Array.from({ length: 20 }, () => consume()));
    // Ya hay 1 intento propio (el rechazado): caben 4 mas hasta peso 10 (5 + 5 propios).
    expect(results.filter((r) => r.allowed)).toHaveLength(4);
    expect(results.filter((r) => !r.allowed)).toHaveLength(16);
  });

  it("borde de ventana: 2 x limite - 1 ya no es posible (el ultimo segundo y el primero suman un limite)", async () => {
    at("2026-11-11T12:14:59Z"); // ultimo segundo de la ventana 0
    for (let i = 0; i < LIMIT; i += 1) expect((await consume()).allowed).toBe(true);
    at("2026-11-11T12:15:00Z"); // primer instante de la ventana 1
    let extra = 0;
    for (let i = 0; i < LIMIT; i += 1) if ((await consume()).allowed) extra += 1;
    expect(extra).toBe(0); // con ventana fija entraban otros 10 (19 o 20 en 2 s)
  });

  it("la ventana anterior se desvanece con el reloj: el peso baja de forma continua", async () => {
    for (let i = 0; i < LIMIT; i += 1) await consume(); // 10 en la ventana 0
    at("2026-11-11T12:22:30Z"); // mitad de la ventana 1: pesa 5
    const first = await consume();
    expect(first).toEqual({ allowed: true, remaining: 4, retryAfter: 450 });
    at("2026-11-11T12:30:00Z"); // ventana 2: la 1 tiene 1 intento y la 0 ya no cuenta
    expect(await consume()).toEqual({ allowed: true, remaining: LIMIT - 2, retryAfter: 900 });
  });

  /** Arma el escenario en una tabla limpia: `LIMIT` intentos al principio de la ventana 0 y uno en la 1. */
  async function blockedInNextWindow(): Promise<{ retryAfter: number; blockedAtMs: number }> {
    await migrator.query(`DELETE FROM "LoginRateLimit"`);
    at("2026-11-11T12:00:00Z");
    for (let i = 0; i < LIMIT; i += 1) await consume();
    at("2026-11-11T12:15:00Z");
    const blocked = await consume();
    expect(blocked.allowed).toBe(false);
    return { retryAfter: blocked.retryAfter, blockedAtMs: current.getTime() };
  }

  it("Retry-After exacto con reloj falso: a r segundos entra y a r - 1 todavia no", async () => {
    const { retryAfter, blockedAtMs } = await blockedInNextWindow();
    expect(retryAfter).toBe(180);

    current = new Date(blockedAtMs + retryAfter * 1000);
    expect((await consume()).allowed).toBe(true);

    await blockedInNextWindow();
    current = new Date(blockedAtMs + (retryAfter - 1) * 1000);
    expect((await consume()).allowed).toBe(false);
  });

  it("Retry-After exacto con el contador saturado: llega a la ventana siguiente", async () => {
    at("2026-11-11T12:05:00Z");
    for (let i = 0; i < LIMIT; i += 1) await consume();
    const blocked = await consume();
    expect(blocked.retryAfter).toBe(764);

    // 764 s despues (12:17:44) entra; un segundo antes, no.
    current = new Date(new Date("2026-11-11T12:05:00Z").getTime() + 764 * 1000);
    expect((await consume()).allowed).toBe(true);
    await migrator.query(`DELETE FROM "LoginRateLimit"`);
    at("2026-11-11T12:05:00Z");
    for (let i = 0; i <= LIMIT; i += 1) await consume();
    current = new Date(new Date("2026-11-11T12:05:00Z").getTime() + 763 * 1000);
    expect((await consume()).allowed).toBe(false);
  });

  it("Retry-After: minimo 1 s y exacto aunque supere una ventana (sin tope)", async () => {
    at("2026-11-11T12:14:59.999Z");
    for (let i = 0; i < LIMIT; i += 1) await consume();
    const last = await consume();
    expect(last.allowed).toBe(false);
    expect(last.retryAfter).toBe(164);
    // Al principio de una ventana con el contador saturado la espera exacta supera la ventana: 1064 s.
    await migrator.query(`DELETE FROM "LoginRateLimit"`);
    at("2026-11-11T12:00:00Z");
    for (let i = 0; i <= LIMIT; i += 1) await consume();
    const saturated = await consume();
    expect(saturated.retryAfter).toBe(1064);
    // A 1064 s entra; a 1063 s todavia no (exacto aunque supere la ventana).
    const base = current.getTime();
    current = new Date(base + 1064 * 1000);
    expect((await consume()).allowed).toBe(true);
    await migrator.query(`DELETE FROM "LoginRateLimit"`);
    current = new Date(base);
    for (let i = 0; i <= LIMIT + 1; i += 1) await consume();
    current = new Date(base + 1063 * 1000);
    expect((await consume()).allowed).toBe(false);
  });

  it("el limite de una ventana de 1 segundo se desliza igual (ventanas cortas)", async () => {
    const run = (ms: number) => {
      current = new Date(T_START + ms);
      return consume(EMAIL, "contact:ip", 2, 1_000);
    };
    expect((await run(0)).allowed).toBe(true);
    expect((await run(1)).allowed).toBe(true);
    expect((await run(2)).allowed).toBe(false);
    // En la ventana siguiente la anterior (acotada en 3) pesa casi entera.
    expect((await run(1_000)).allowed).toBe(false);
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

  it("la limpieza conserva la ventana anterior (la retencion de 24 h supera dos ventanas) y no toca contadores persistentes", async () => {
    const repository = createRateLimitRepository(sequelize);
    const keyHash = hashRateLimitKey(SALT, "auth:2fa:failures", "usuario");
    for (let i = 0; i < 3; i += 1) {
      await repository.incrementAttempts({
        keyHash,
        windowStart: PERSISTENT_WINDOW_START,
        now: current,
        cap: 1_000_000,
      });
    }
    for (let i = 0; i < LIMIT; i += 1) await consume(); // ventana 0 llena
    current = new Date("2026-11-11T12:15:00Z");
    expect(await limiter.cleanupExpired()).toBe(0); // nada vencio: la anterior sigue pesando
    expect((await consume()).allowed).toBe(false);

    // Semanas despues: se van las ventanas vencidas, no el contador acumulado.
    current = new Date("2026-12-25T12:00:00Z");
    expect(await limiter.cleanupExpired()).toBe(2);
    const { rows } = await migrator.query<{ attempts: number; windowStart: Date }>(
      `SELECT "attempts","windowStart" FROM "LoginRateLimit"`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attempts: 3 });
    expect(new Date(rows[0]!.windowStart).getTime()).toBe(0);
    // Solo `reset` lo borra.
    await limiter.reset("auth:2fa:failures", "usuario");
    expect((await migrator.query(`SELECT 1 FROM "LoginRateLimit"`)).rows).toHaveLength(0);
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
      // 10 intentos en la ventana (contador de 11 con el rechazado): la espera exacta supera la ventana (1064 s).
      expect(blocked.headers["retry-after"]).toBe("1064");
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
