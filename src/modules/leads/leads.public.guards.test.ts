import express, { type RequestHandler } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  FAKE_TURNSTILE_TOKENS,
  FakeTurnstileVerifier,
} from "../../integrations/turnstile/index.js";
import { createErrorHandler } from "../../shared/middlewares/errorHandler.js";
import type { ConsumeInput, ConsumeResult, RateLimiter } from "../../shared/ratelimit/index.js";
import { DEFAULT_LEADS_CONFIG } from "./leads.config.js";
import {
  contactRateLimits,
  honeypotGuard,
  requireSignedClientIp,
  turnstileGuard,
  visitorRateLimit,
} from "./leads.public.guards.js";

const TENANT = "11111111-1111-4111-8111-111111111111";

/** Limitador falso: cuenta por scope+valor y rechaza al pasar `limit`. Anota las claves que le llegaron. */
function fakeLimiter() {
  const counts = new Map<string, number>();
  const seen: ConsumeInput[] = [];
  const limiter: RateLimiter = {
    consume(input: ConsumeInput): Promise<ConsumeResult> {
      seen.push(input);
      const key = `${input.scope}|${input.value}`;
      const used = (counts.get(key) ?? 0) + 1;
      counts.set(key, used);
      return Promise.resolve({ allowed: used <= input.limit, remaining: 0, retryAfter: 42 });
    },
  } as RateLimiter;
  return { limiter, seen };
}

/** App minima: simula lo que dejan la firma y la transaccion (`res.locals.site`) y luego corre los guardas. */
function appWith(guards: RequestHandler[], site?: { tenantId: string; clientIp?: string }) {
  const app = express();
  app.use(express.json());
  app.post(
    "/x",
    (_req, res, next) => {
      if (site) res.locals.site = { tenantStatus: "active", ...site };
      next();
    },
    ...guards,
    (_req, res) => {
      res.status(201).json({ reached: true });
    },
  );
  app.use(createErrorHandler({ nodeEnv: "test" }));
  return app;
}

describe("honeypotGuard (D15 punto 4)", () => {
  const app = appWith([honeypotGuard()]);

  it("campo `website` vacio o ausente: sigue", async () => {
    expect((await request(app).post("/x").send({})).status).toBe(201);
    expect((await request(app).post("/x").send({ website: "" })).status).toBe(201);
    expect((await request(app).post("/x").send({ website: "   " })).status).toBe(201);
  });

  it.each([["http://spam.example"], ["x"], [123], [true], [{ a: 1 }], [["a"]]])(
    "campo `website` con %j: 200 simulado con el mismo cuerpo que el exito, sin llegar al handler",
    async (value) => {
      const res = await request(app).post("/x").send({ website: value });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: "success",
        data: { received: true },
        message: "Consulta recibida.",
      });
    },
  );

  it("un cuerpo que no es un objeto no rompe el guarda (lo rechaza despues la validacion)", async () => {
    const res = await request(app).post("/x").set("Content-Type", "application/json").send("[1,2]");
    expect(res.status).toBe(201);
  });
});

describe("turnstileGuard (decision del humano, 2026-11-14)", () => {
  const withVerifier = (fake: FakeTurnstileVerifier) => appWith([turnstileGuard(fake)]);

  it("token valido: sigue", async () => {
    const fake = new FakeTurnstileVerifier();
    const res = await request(withVerifier(fake))
      .post("/x")
      .send({ turnstileToken: FAKE_TURNSTILE_TOKENS.valid });
    expect(res.status).toBe(201);
    expect(fake.calls).toEqual([FAKE_TURNSTILE_TOKENS.valid]);
  });

  it("token invalido: 200 simulado y no llega al handler", async () => {
    const fake = new FakeTurnstileVerifier();
    const res = await request(withVerifier(fake))
      .post("/x")
      .send({ turnstileToken: FAKE_TURNSTILE_TOKENS.invalid });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ received: true });
  });

  it.each([[undefined], [""], [123], [null], [{}], ["x".repeat(2049)]])(
    "token ausente o mal formado (%j): 200 simulado SIN llamar a Cloudflare",
    async (token) => {
      const fake = new FakeTurnstileVerifier();
      const res = await request(withVerifier(fake)).post("/x").send({ turnstileToken: token });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ received: true });
      expect(fake.calls).toEqual([]);
    },
  );

  it("Cloudflare caido: 503 SERVICE_UNAVAILABLE con Retry-After y sin llegar al handler", async () => {
    const fake = new FakeTurnstileVerifier();
    const res = await request(withVerifier(fake))
      .post("/x")
      .send({ turnstileToken: FAKE_TURNSTILE_TOKENS.unavailable });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: "error",
      message: "Servicio no disponible",
      code: "SERVICE_UNAVAILABLE",
    });
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("el cuerpo del 200 simulado es IDENTICO al del exito real (el bot no distingue por el cuerpo)", async () => {
    const fake = new FakeTurnstileVerifier();
    const simulated = await request(withVerifier(fake)).post("/x").send({});
    expect(simulated.body).toEqual({
      status: "success",
      data: { received: true },
      message: "Consulta recibida.",
    });
  });
});

describe("visitorRateLimit: por IP del visitante y tenant", () => {
  it("la clave es tenant + IP firmada (IPv6 por /64), nunca la IP sola ni del body", async () => {
    const { limiter, seen } = fakeLimiter();
    const app = appWith([visitorRateLimit(limiter, DEFAULT_LEADS_CONFIG)], {
      tenantId: TENANT,
      clientIp: "2001:db8:1:2:aaaa:bbbb:cccc:dddd",
    });
    await request(app).post("/x").send({ clientIp: "9.9.9.9", tenantId: "otro" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      scope: "leads:public:visitor",
      value: `${TENANT}|2001:db8:1:2::/64`,
      limit: DEFAULT_LEADS_CONFIG.visitorIpPerHour,
      windowMs: 3_600_000,
    });
  });

  it("supera el limite: 429 RATE_LIMITED con Retry-After", async () => {
    const { limiter } = fakeLimiter();
    const app = appWith(
      [visitorRateLimit(limiter, { ...DEFAULT_LEADS_CONFIG, visitorIpPerHour: 2 })],
      {
        tenantId: TENANT,
        clientIp: "203.0.113.7",
      },
    );
    expect((await request(app).post("/x").send({})).status).toBe(201);
    expect((await request(app).post("/x").send({})).status).toBe(201);
    const blocked = await request(app).post("/x").send({});
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe("RATE_LIMITED");
    expect(blocked.headers["retry-after"]).toBe("42");
  });

  it("sin IP firmada esta capa no limita ni consulta el almacen", async () => {
    const { limiter, seen } = fakeLimiter();
    const app = appWith(
      [visitorRateLimit(limiter, { ...DEFAULT_LEADS_CONFIG, visitorIpPerHour: 1 })],
      {
        tenantId: TENANT,
      },
    );
    for (let i = 0; i < 3; i += 1)
      expect((await request(app).post("/x").send({})).status).toBe(201);
    expect(seen).toEqual([]);
  });
});

describe("contactRateLimits: por email y telefono, cada uno por separado", () => {
  it("limita por contacto y tenant; un contacto distinto tiene su propio contador", async () => {
    const { limiter } = fakeLimiter();
    const app = appWith(
      contactRateLimits(limiter, { ...DEFAULT_LEADS_CONFIG, contactPerHour: 1 }),
      {
        tenantId: TENANT,
      },
    );
    expect((await request(app).post("/x").send({ email: "a@example.com" })).status).toBe(201);
    expect((await request(app).post("/x").send({ email: "b@example.com" })).status).toBe(201);
    const blocked = await request(app).post("/x").send({ email: "a@example.com" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers["retry-after"]).toBe("42");
    // El telefono tiene su propio contador: cambiar de email no esquiva el limite del telefono.
    expect((await request(app).post("/x").send({ phone: "+5493434123456" })).status).toBe(201);
    expect(
      (await request(app).post("/x").send({ email: "c@example.com", phone: "+5493434123456" }))
        .status,
    ).toBe(429);
  });

  it("las claves llevan el tenant (el mismo email en otro tenant no comparte contador)", async () => {
    const { limiter, seen } = fakeLimiter();
    const app = appWith(contactRateLimits(limiter, DEFAULT_LEADS_CONFIG), { tenantId: TENANT });
    await request(app).post("/x").send({ email: "a@example.com" });
    expect(seen.map((s) => s.value)).toEqual([`${TENANT}|a@example.com`]);
  });
});

describe("requireSignedClientIp", () => {
  it("con IP firmada sigue; sin ella, 422 en `clientIp`", async () => {
    const ok = appWith([requireSignedClientIp()], { tenantId: TENANT, clientIp: "203.0.113.7" });
    expect((await request(ok).post("/x").send({})).status).toBe(201);
    const missing = appWith([requireSignedClientIp()], { tenantId: TENANT });
    const res = await request(missing).post("/x").send({});
    expect(res.status).toBe(422);
    expect(res.body.errors).toEqual([{ field: "clientIp", message: expect.any(String) }]);
  });
});

describe("rechazos del formulario -> MetricRejection (M6-03)", () => {
  type Reason = "lead_honeypot" | "lead_turnstile" | "lead_rate_limited";
  const sink = () => {
    const recorded: Array<{ tenantId: string; reason: Reason }> = [];
    return {
      recorded,
      record: (tenantId: string, reason: Reason) => {
        recorded.push({ tenantId, reason });
      },
    };
  };

  it("honeypot activado: cuenta lead_honeypot (y el cuerpo sigue siendo el del exito)", async () => {
    const s = sink();
    const app = appWith([honeypotGuard(s)], { tenantId: TENANT });
    expect((await request(app).post("/x").send({})).status).toBe(201);
    expect((await request(app).post("/x").send({ website: "http://spam.example" })).status).toBe(
      200,
    );
    expect(s.recorded).toEqual([{ tenantId: TENANT, reason: "lead_honeypot" }]);
  });

  it("Turnstile invalido o ausente cuenta lead_turnstile; valido y caido (503) no cuentan", async () => {
    const s = sink();
    const app = appWith([turnstileGuard(new FakeTurnstileVerifier(), s)], { tenantId: TENANT });
    const send = (body: object) => request(app).post("/x").send(body);
    expect((await send({ turnstileToken: FAKE_TURNSTILE_TOKENS.valid })).status).toBe(201);
    expect((await send({ turnstileToken: FAKE_TURNSTILE_TOKENS.invalid })).status).toBe(200);
    expect((await send({})).status).toBe(200); // sin token
    expect((await send({ turnstileToken: FAKE_TURNSTILE_TOKENS.unavailable })).status).toBe(503);
    expect(s.recorded).toEqual([
      { tenantId: TENANT, reason: "lead_turnstile" },
      { tenantId: TENANT, reason: "lead_turnstile" },
    ]);
  });

  it("limite por visitante y por contacto (429) cuentan lead_rate_limited; lo permitido no", async () => {
    const s = sink();
    const { limiter } = fakeLimiter();
    const visitor = appWith(
      [visitorRateLimit(limiter, { ...DEFAULT_LEADS_CONFIG, visitorIpPerHour: 1 }, s)],
      { tenantId: TENANT, clientIp: "203.0.113.7" },
    );
    expect((await request(visitor).post("/x").send({})).status).toBe(201);
    expect((await request(visitor).post("/x").send({})).status).toBe(429);
    const contact = appWith(
      contactRateLimits(limiter, { ...DEFAULT_LEADS_CONFIG, contactPerHour: 1 }, s),
      { tenantId: TENANT },
    );
    expect((await request(contact).post("/x").send({ email: "z@example.com" })).status).toBe(201);
    expect((await request(contact).post("/x").send({ email: "z@example.com" })).status).toBe(429);
    expect(s.recorded).toEqual([
      { tenantId: TENANT, reason: "lead_rate_limited" },
      { tenantId: TENANT, reason: "lead_rate_limited" },
    ]);
  });

  it("sin sink los guardas funcionan igual (el conteo es opcional)", async () => {
    const app = appWith([honeypotGuard()], { tenantId: TENANT });
    expect((await request(app).post("/x").send({ website: "x" })).status).toBe(200);
  });
});
