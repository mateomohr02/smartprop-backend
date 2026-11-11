import { ApiErrorResponseSchema } from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";

/**
 * T7 / A2: el rate limit por IP no se esquiva falsificando `X-Forwarded-For`. `req.ip` sale de
 * TRUST_PROXY_HOPS (numero exacto de saltos); con 0 saltos el header se ignora por completo.
 */
describe("rate limit por IP y X-Forwarded-For falsificado", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    // Tope por IP bajo para poder agotarlo; el del email queda alto para no mezclar los limites.
    h = await startAuthHarness({ config: { loginIpMaxAttempts: 3, loginMaxAttempts: 1000 } });
  });
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  const attempt = (app: ReturnType<AuthHarness["build"]>["app"], forwarded: string, n: number) =>
    request(app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", forwarded)
      .send({ email: `intento-${n}@example.com`, password: "incorrecta" });

  it("con 0 saltos el header se ignora: rotar la IP declarada no evita el bloqueo", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      statuses.push((await attempt(h.app, `203.0.113.${i + 1}`, i)).status);
    }
    // Los 3 primeros llegan al login (401); del cuarto en adelante, 429 por la IP real del socket.
    expect(statuses).toEqual([401, 401, 401, 429, 429]);
    const blocked = await attempt(h.app, "198.51.100.77", 99);
    expect(ApiErrorResponseSchema.parse(blocked.body)).toMatchObject({ code: "RATE_LIMITED" });
  });

  it("con 1 salto se toma la IP que anota el proxy de confianza, no lo que antepone el cliente", async () => {
    const { app } = h.build({ TRUST_PROXY_HOPS: 1 });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      // El cliente antepone IPs distintas; la ultima la agrego el proxy y es siempre la misma.
      statuses.push((await attempt(app, `10.0.0.${i + 1}, 198.51.100.9`, i)).status);
    }
    expect(statuses).toEqual([401, 401, 401, 429, 429]);
    // Otra IP real (otro cliente detras del proxy) tiene su propio contador.
    expect((await attempt(app, "10.0.0.1, 198.51.100.200", 100)).status).toBe(401);
  });

  it("el contador por email corre aparte del de IP: cambiar de IP no reinicia el del email", async () => {
    const strict = await startAuthHarness({ config: { loginMaxAttempts: 2 } });
    try {
      const login = (ip: string) =>
        request(strict.app)
          .post("/api/v1/auth/login")
          .set("X-Forwarded-For", ip)
          .send({ email: strict.seed.a.ownerEmail, password: "incorrecta" });
      const { app } = strict.build({ TRUST_PROXY_HOPS: 1 });
      const viaProxy = (ip: string) =>
        request(app)
          .post("/api/v1/auth/login")
          .set("X-Forwarded-For", ip)
          .send({ email: strict.seed.a.ownerEmail, password: "incorrecta" });
      expect((await login("1.1.1.1")).status).toBe(401);
      expect((await viaProxy("2.2.2.2")).status).toBe(401);
      expect((await viaProxy("3.3.3.3")).status).toBe(429);
    } finally {
      await strict.close();
    }
  });
});
