import { randomBytes } from "node:crypto";
import { pino } from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createSequelize } from "./db/sequelize.js";
import { FakeClock } from "./shared/clock/index.js";
import { createAesGcmCipher } from "./shared/crypto/index.js";
import { CLIENT_IP_HEADERS, signClientIp } from "./shared/http/client-ip.js";
import { createRouteRegistry } from "./shared/http/route-registry.js";
import { createChallengeService, createJwtService } from "./shared/jwt/index.js";
import type { ConsumeInput, RateLimiter } from "./shared/ratelimit/index.js";

const clock = new FakeClock("2026-11-11T12:00:00Z");
const secret = randomBytes(48).toString("base64");
/** Armada en runtime: no es un secreto real. */
const SERVER_KEY = randomBytes(24).toString("hex");
const WRONG_KEY = randomBytes(24).toString("hex");
const nowSeconds = (): number => Math.floor(clock.now().getTime() / 1000);

/** Limitador que solo registra las claves que se le piden (sin base de datos). */
function recordingLimiter() {
  const calls: ConsumeInput[] = [];
  const limiter: RateLimiter = {
    consume: (input) => {
      calls.push(input);
      return Promise.resolve({ allowed: true, remaining: 1, retryAfter: 1 });
    },
    reset: () => Promise.resolve(),
    cleanupExpired: () => Promise.resolve(0),
  };
  return { calls, limiter };
}

function buildApp(options: { trustProxyHops?: number; serverKeys?: string[] } = {}) {
  const { calls, limiter } = recordingLimiter();
  const app = createApp({
    env: {
      NODE_ENV: "test",
      CORS_ORIGINS: ["http://app.test"],
      TRUST_PROXY_HOPS: options.trustProxyHops ?? 0,
    },
    logger: pino({ level: "silent" }),
    clock,
    registry: createRouteRegistry(),
    rateLimiter: limiter,
    security: {
      // Conexion perezosa: nunca se abre (los pedidos sin cookie se rechazan antes de la base).
      sequelize: createSequelize("postgresql://u:p@127.0.0.1:1/x"),
      jwt: createJwtService({ secrets: [secret], issuer: "iss", ttlSeconds: 900, clock }),
      challenge: createChallengeService({ secrets: [secret], ttlSeconds: 300, clock }),
      cipher: createAesGcmCipher([randomBytes(32).toString("base64")]),
      rateLimitSalt: "sal-de-prueba-0123456789",
      smartpropServerSecrets: options.serverKeys ?? [SERVER_KEY],
    },
  });
  return { app, calls };
}

const REFRESH = "/api/v1/auth/refresh";
const refreshKeys = (calls: ConsumeInput[]) =>
  calls.filter((call) => call.scope === "auth:refresh:ip").map((call) => call.value);

function signedHeaders(ip: string, key = SERVER_KEY, ts = nowSeconds()): Record<string, string> {
  return {
    [CLIENT_IP_HEADERS.ip]: ip,
    [CLIENT_IP_HEADERS.ts]: String(ts),
    [CLIENT_IP_HEADERS.sig]: signClientIp(key, ip, ts),
  };
}

describe("IP real del visitante en los limites por IP de la superficie auth (A1/M5/B10)", () => {
  it("sin headers: la clave es la IP de la conexion", async () => {
    const { app, calls } = buildApp();
    const res = await request(app).post(REFRESH);
    expect(res.status).toBe(401);
    expect(refreshKeys(calls)).toEqual(["127.0.0.1"]);
  });

  it("firma valida: la clave pasa a ser la IP firmada (no la del servidor de SmartProp)", async () => {
    const { app, calls } = buildApp();
    await request(app).post(REFRESH).set(signedHeaders("203.0.113.5"));
    expect(refreshKeys(calls)).toEqual(["203.0.113.5"]);
  });

  it("IPv6 firmada: se agrupa por /64 como cualquier IPv6", async () => {
    const { app, calls } = buildApp();
    await request(app).post(REFRESH).set(signedHeaders("2001:db8:1:2:aaaa:bbbb:cccc:dddd"));
    await request(app).post(REFRESH).set(signedHeaders("2001:db8:1:2:1:2:3:4"));
    expect(refreshKeys(calls)).toEqual(["2001:db8:1:2::/64", "2001:db8:1:2::/64"]);
  });

  it("dos IPs distintas firmadas no comparten cupo", async () => {
    const { app, calls } = buildApp();
    await request(app).post(REFRESH).set(signedHeaders("203.0.113.5"));
    await request(app).post(REFRESH).set(signedHeaders("198.51.100.77"));
    const keys = refreshKeys(calls);
    expect(keys).toEqual(["203.0.113.5", "198.51.100.77"]);
    expect(new Set(keys).size).toBe(2);
  });

  it("firma invalida (clave ajena), vencida, del futuro o ausente: se ignora y se usa req.ip", async () => {
    const { app, calls } = buildApp();
    const now = nowSeconds();
    await request(app).post(REFRESH).set(signedHeaders("203.0.113.5", WRONG_KEY));
    await request(app)
      .post(REFRESH)
      .set(signedHeaders("203.0.113.5", SERVER_KEY, now - 120));
    await request(app)
      .post(REFRESH)
      .set(signedHeaders("203.0.113.5", SERVER_KEY, now + 120));
    await request(app)
      .post(REFRESH)
      .set({ [CLIENT_IP_HEADERS.ip]: "203.0.113.5", [CLIENT_IP_HEADERS.ts]: String(now) });
    expect(refreshKeys(calls)).toEqual(["127.0.0.1", "127.0.0.1", "127.0.0.1", "127.0.0.1"]);
  });

  it("falsificar X-Forwarded-For o los headers sin firma no gana nada (ni cambia ni evita el cupo)", async () => {
    const { app, calls } = buildApp({ trustProxyHops: 0 });
    // Sin saltos de proxy confiables, X-Forwarded-For no se lee: la clave sigue siendo la conexion.
    await request(app).post(REFRESH).set("X-Forwarded-For", "9.9.9.9");
    await request(app)
      .post(REFRESH)
      .set("X-Forwarded-For", "9.9.9.9")
      .set({ [CLIENT_IP_HEADERS.ip]: "9.9.9.9", [CLIENT_IP_HEADERS.sig]: "ab".repeat(32) });
    expect(refreshKeys(calls)).toEqual(["127.0.0.1", "127.0.0.1"]);
  });

  it("sin claves del servidor configuradas, los headers firmados se ignoran", async () => {
    const { app, calls } = buildApp({ serverKeys: [] });
    await request(app).post(REFRESH).set(signedHeaders("203.0.113.5"));
    expect(refreshKeys(calls)).toEqual(["127.0.0.1"]);
  });

  it("rotacion: tambien vale la firma hecha con la clave anterior", async () => {
    const previous = randomBytes(24).toString("hex");
    const { app, calls } = buildApp({ serverKeys: [SERVER_KEY, previous] });
    await request(app).post(REFRESH).set(signedHeaders("203.0.113.5", previous));
    expect(refreshKeys(calls)).toEqual(["203.0.113.5"]);
  });

  it("aplica a todas las rutas de auth con limite por IP (login, 2fa, forgot, reset, invitacion, logout)", async () => {
    const { app, calls } = buildApp();
    const headers = signedHeaders("203.0.113.5");
    const body = {
      email: "a@example.com",
      password: "x".repeat(12),
      token: "t".repeat(40),
      code: "123456",
    };
    for (const path of [
      "/api/v1/auth/login",
      "/api/v1/auth/login/2fa",
      "/api/v1/auth/logout",
      "/api/v1/auth/invitations/accept",
      "/api/v1/auth/password/forgot",
      "/api/v1/auth/password/reset",
    ]) {
      await request(app).post(path).set(headers).send(body);
    }
    const ipScopes = calls.filter((call) => call.scope.endsWith(":ip"));
    expect(ipScopes.map((call) => call.scope).sort()).toEqual(
      [
        "auth:forgot:ip",
        "auth:invitation:ip",
        "auth:login:ip",
        "auth:logout:ip",
        "auth:reset:ip",
        "auth:2fa:ip",
      ].sort(),
    );
    for (const call of ipScopes) expect(call.value, call.scope).toBe("203.0.113.5");
  });
});
