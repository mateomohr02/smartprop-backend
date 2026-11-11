import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createErrorHandler } from "../middlewares/errorHandler.js";
import {
  hashRateLimitKey,
  normalizeEmailKey,
  type ConsumeInput,
  type ConsumeResult,
  type RateLimiter,
} from "./rate-limiter.js";
import { ipKey, rateLimit } from "./rateLimit.middleware.js";

function fakeLimiter(
  decide: (input: ConsumeInput) => ConsumeResult | Error,
): RateLimiter & { calls: ConsumeInput[] } {
  const calls: ConsumeInput[] = [];
  return {
    calls,
    consume(input) {
      calls.push(input);
      const result = decide(input);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
    reset: () => Promise.resolve(),
    cleanupExpired: () => Promise.resolve(0),
  };
}

const ALLOW: ConsumeResult = { allowed: true, remaining: 5, retryAfter: 60 };

function build(limiter: RateLimiter, failOpen?: boolean) {
  const app = express();
  app.use(express.json());
  let reachedHandler = 0;
  app.post(
    "/login",
    rateLimit({
      limiter,
      limit: 10,
      windowMs: 900_000,
      failOpen,
      keys: (req) => [
        { scope: "login:email", value: normalizeEmailKey(String(req.body?.email ?? "")) },
        ...ipKey("login:ip")(req),
      ],
    }),
    (_req, res) => {
      reachedHandler += 1;
      res.json({ ok: true });
    },
  );
  app.use(createErrorHandler({ nodeEnv: "test" }));
  return { app, reached: () => reachedHandler };
}

describe("hash de claves", () => {
  it("es HMAC determinista, depende de la sal y del namespace, y no contiene el valor", () => {
    const salt = "sal-de-prueba-0123456789";
    const hash = hashRateLimitKey(salt, "login:email", "ana@example.com");
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(hashRateLimitKey(salt, "login:email", "ana@example.com"));
    expect(hash).not.toBe(
      hashRateLimitKey("otra-sal-de-prueba-0123", "login:email", "ana@example.com"),
    );
    expect(hash).not.toBe(hashRateLimitKey(salt, "login:ip", "ana@example.com"));
    expect(hash).not.toContain("ana");
  });

  it("normalizeEmailKey recorta y pasa a minusculas", () => {
    expect(normalizeEmailKey("  Ana@Example.COM ")).toBe("ana@example.com");
  });
});

describe("rateLimit middleware", () => {
  it("deja pasar mientras no se agote y consume una clave por email y otra por IP", async () => {
    const limiter = fakeLimiter(() => ALLOW);
    const { app, reached } = build(limiter);
    const res = await request(app).post("/login").send({ email: "Ana@Example.com" });
    expect(res.status).toBe(200);
    expect(reached()).toBe(1);
    expect(limiter.calls.map((c) => c.scope).sort()).toEqual(["login:email", "login:ip"]);
    expect(limiter.calls.find((c) => c.scope === "login:email")?.value).toBe("ana@example.com");
    expect(limiter.calls.every((c) => c.limit === 10 && c.windowMs === 900_000)).toBe(true);
  });

  it("responde 429 RATE_LIMITED con Retry-After y NO llega al handler", async () => {
    const limiter = fakeLimiter((input) =>
      input.scope === "login:email"
        ? { allowed: false, remaining: 0, retryAfter: 120 }
        : { allowed: true, remaining: 3, retryAfter: 30 },
    );
    const { app, reached } = build(limiter);
    const res = await request(app).post("/login").send({ email: "ana@example.com" });
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("120");
    expect(res.body).toMatchObject({ status: "fail", code: "RATE_LIMITED" });
    expect(JSON.stringify(res.body)).not.toContain("ana@example.com");
    expect(reached()).toBe(0);
  });

  it("con varias claves agotadas usa el Retry-After mayor", async () => {
    const limiter = fakeLimiter((input) => ({
      allowed: false,
      remaining: 0,
      retryAfter: input.scope === "login:ip" ? 300 : 100,
    }));
    const res = await request(build(limiter).app).post("/login").send({ email: "a@example.com" });
    expect(res.headers["retry-after"]).toBe("300");
  });

  it("no limita claves vacias (email ausente) pero si la IP", async () => {
    const limiter = fakeLimiter(() => ALLOW);
    await request(build(limiter).app).post("/login").send({});
    expect(limiter.calls.map((c) => c.scope)).toEqual(["login:ip"]);
  });

  it("si el almacen falla, falla cerrado por defecto (5xx generico) y no llega al handler", async () => {
    const limiter = fakeLimiter(() => new Error("db caida"));
    const { app, reached } = build(limiter);
    const res = await request(app).post("/login").send({ email: "a@example.com" });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ status: "error", message: "Error interno del servidor" });
    expect(reached()).toBe(0);
  });

  it("con failOpen deja pasar si el almacen falla", async () => {
    const limiter = fakeLimiter(() => new Error("db caida"));
    const { app, reached } = build(limiter, true);
    const res = await request(app).post("/login").send({ email: "a@example.com" });
    expect(res.status).toBe(200);
    expect(reached()).toBe(1);
  });
});
