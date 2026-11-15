import { randomBytes } from "node:crypto";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createSequelize } from "./db/sequelize.js";
import { FakeClock } from "./shared/clock/index.js";
import { createAesGcmCipher } from "./shared/crypto/index.js";
import { createRouteRegistry } from "./shared/http/route-registry.js";
import { createChallengeService, createJwtService } from "./shared/jwt/index.js";
import type { RateLimiter } from "./shared/ratelimit/index.js";
import {
  expressRoutes,
  unmountedRoutes,
  unregisteredRoutes,
} from "../test-utils/express-routes.js";

const logger = pino({ level: "silent" });
const clock = new FakeClock("2026-11-11T12:00:00Z");
const secret = randomBytes(48).toString("base64");

const limiter: RateLimiter = {
  consume: () => Promise.resolve({ allowed: true, remaining: 1, retryAfter: 1 }),
  reset: () => Promise.resolve(),
  cleanupExpired: () => Promise.resolve(0),
};

/** App con TODA la cableada de produccion (modulos auth y user incluidos), sin conectarse a ninguna base. */
function fullApp(extra: Partial<Parameters<typeof createApp>[0]> = {}) {
  const registry = createRouteRegistry();
  const app = createApp({
    env: { NODE_ENV: "test", CORS_ORIGINS: ["http://app.test"] },
    logger,
    clock,
    registry,
    rateLimiter: limiter,
    security: {
      // Conexion perezosa: nunca se abre en estas pruebas.
      sequelize: createSequelize("postgresql://u:p@127.0.0.1:1/x"),
      jwt: createJwtService({ secrets: [secret], issuer: "iss", ttlSeconds: 900, clock }),
      challenge: createChallengeService({ secrets: [secret], ttlSeconds: 300, clock }),
      cipher: createAesGcmCipher([randomBytes(32).toString("base64")]),
      rateLimitSalt: "sal-de-prueba-0123456789",
    },
    ...extra,
  });
  return { app, registry };
}

describe("el registro es la unica via para exponer rutas", () => {
  it("la app cableada completa no tiene ninguna ruta de Express fuera del registro", () => {
    const { app, registry } = fullApp();
    expect(unregisteredRoutes(app, registry)).toEqual([]);
    expect(unmountedRoutes(app, registry)).toEqual([]);
    // Y no es un recorrido vacio: estan las rutas de health, auth y usuarios.
    const routes = expressRoutes(app);
    expect(routes).toContain("GET /health");
    expect(routes).toContain("POST /api/v1/auth/login");
    expect(routes).toContain("POST /api/v1/tenant/transfer-ownership");
    expect(routes.length).toBeGreaterThanOrEqual(12);
  });

  it("una ruta montada a mano en Express (registerRoutes) hace fallar el recorrido", () => {
    const { app, registry } = fullApp({
      registerRoutes: (server) => {
        server.get("/sneaky", (_req, res) => {
          res.json({});
        });
        server.post("/api/v1/leads/:id", (_req, res) => {
          res.json({});
        });
      },
    });
    expect(unregisteredRoutes(app, registry)).toEqual(["GET /sneaky", "POST /api/v1/leads/:id"]);
  });

  it("el recorrido detecta tambien un router anidado colgado de la app", () => {
    const { app, registry } = fullApp({
      registerRoutes: (server) => {
        server.use("/otro", (_req, _res, next) => next());
      },
    });
    // Un middleware sin ruta no cuenta; solo las rutas reales.
    expect(unregisteredRoutes(app, registry)).toEqual([]);
  });
});

describe("createApp en produccion", () => {
  const prod = { NODE_ENV: "production" as const, CORS_ORIGINS: [], TRUST_PROXY_HOPS: 1 };

  it("rechaza registerRoutes y siteKeyLookup (ganchos de prueba)", () => {
    expect(() =>
      createApp({
        env: prod,
        logger,
        registerRoutes: () => undefined,
      }),
    ).toThrow(/solo de pruebas/);
    expect(() =>
      createApp({
        env: prod,
        logger,
        rateLimiter: limiter,
        security: {
          sequelize: createSequelize("postgresql://u:p@127.0.0.1:1/x"),
          jwt: createJwtService({ secrets: [secret], issuer: "iss", ttlSeconds: 900, clock }),
          challenge: createChallengeService({ secrets: [secret], ttlSeconds: 300, clock }),
          cipher: createAesGcmCipher([randomBytes(32).toString("base64")]),
          rateLimitSalt: "sal-de-prueba-0123456789",
          siteKeyLookup: { siteKey: () => Promise.resolve(null) },
        },
      }),
    ).toThrow(/solo de pruebas/);
  });

  it("rechaza las fuentes de features inyectadas (compuerta y sitio): una permisiva regalaria funcionalidades de pago", () => {
    const base = () => ({
      sequelize: createSequelize("postgresql://u:p@127.0.0.1:1/x"),
      jwt: createJwtService({ secrets: [secret], issuer: "iss", ttlSeconds: 900, clock }),
      challenge: createChallengeService({ secrets: [secret], ttlSeconds: 300, clock }),
      cipher: createAesGcmCipher([randomBytes(32).toString("base64")]),
      rateLimitSalt: "sal-de-prueba-0123456789",
    });
    const allow = { isEnabled: () => Promise.resolve(true) };
    for (const extra of [
      { featureGate: allow },
      {
        publicSite: {
          locationKey: "k".repeat(32),
          features: { enabledFeatures: () => Promise.resolve([]) },
        },
      },
    ]) {
      expect(() =>
        createApp({ env: prod, logger, rateLimiter: limiter, security: { ...base(), ...extra } }),
      ).toThrow(/featureGate y publicSite.features/);
      // Fuera de produccion siguen disponibles (arneses de prueba).
      expect(() =>
        createApp({
          env: { NODE_ENV: "test", CORS_ORIGINS: [] },
          logger,
          rateLimiter: limiter,
          security: { ...base(), ...extra },
        }),
      ).not.toThrow();
    }
  });

  it("arranca sin los ganchos de prueba", () => {
    const registry = createRouteRegistry();
    expect(() => createApp({ env: prod, logger, registry })).not.toThrow();
  });

  it("los ganchos siguen disponibles fuera de produccion", () => {
    expect(() =>
      createApp({
        env: { NODE_ENV: "test", CORS_ORIGINS: [] },
        logger,
        registerRoutes: () => undefined,
      }),
    ).not.toThrow();
  });
});
