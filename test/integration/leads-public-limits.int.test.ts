import { ApiErrorResponseSchema, contactFormStateFromOutcome } from "@smartprop/shared";
import type request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FAKE_TURNSTILE_TOKENS } from "../../src/integrations/turnstile/index.js";
import { startLeadsWorld, type LeadsWorld } from "../../test-utils/leads-world.js";

/**
 * Velocidad de `POST /public/leads` (M5-02, L03, decision del humano del 2026-11-14): rate limit por IP del VISITANTE
 * (la manda el sitio dentro de la firma), por tenant y por contacto; 429 con `Retry-After` y estado visible "limitado"
 * en el sitio. El limitador usa su propio pool de conexiones y la ventana corre con el reloj inyectado.
 */
describe("POST /public/leads · rate limit (429 con Retry-After)", () => {
  let world: LeadsWorld;
  beforeAll(async () => {
    world = await startLeadsWorld({
      config: { visitorIpPerHour: 3, contactPerHour: 2, publicTenantPerMinute: 8 },
    });
  }, 240_000);
  beforeEach(async () => {
    await world.reset();
  });
  afterAll(async () => {
    await world?.close();
  });

  const total = async (table: string): Promise<number> =>
    Number(
      (
        await world.q<{ n: string }>(
          `SELECT count(*)::text AS n FROM "${table}" WHERE "tenantId" = $1`,
          [world.tenantId.a],
        )
      )[0]!.n,
    );
  const email = (n: number): string => `visitante${String(n)}@example.com`;
  const retryAfter = (res: request.Response): number => Number(res.headers["retry-after"]);

  describe("por IP del visitante y tenant", () => {
    it("la cuarta consulta desde la misma IP es 429 RATE_LIMITED con Retry-After, y el sitio muestra el estado 'limitado'", async () => {
      const ip = "203.0.113.50";
      for (const n of [1, 2, 3]) {
        expect((await world.submit("a", { email: email(n) }, { clientIp: ip })).status).toBe(201);
      }
      const blocked = await world.submit("a", { email: email(4) }, { clientIp: ip });
      expect(blocked.status).toBe(429);
      expect(ApiErrorResponseSchema.parse(blocked.body)).toMatchObject({
        status: "fail",
        code: "RATE_LIMITED",
      });
      expect(retryAfter(blocked)).toBeGreaterThan(0);
      expect(
        contactFormStateFromOutcome({
          kind: "response",
          httpStatus: blocked.status,
          retryAfterSeconds: retryAfter(blocked),
        }),
      ).toEqual({ status: "rate_limited", retryAfterSeconds: retryAfter(blocked) });
      // El rechazado no guarda NADA (ni contacto ni lead ni outbox).
      expect(await total("Contact")).toBe(3);
      expect(await total("Lead")).toBe(3);
      expect(await total("OutboxJob")).toBe(6);
    });

    it("otra IP no esta limitada, y la misma IP hacia otro tenant tampoco (el contador es por tenant e IP)", async () => {
      const ip = "203.0.113.51";
      for (const n of [1, 2, 3]) await world.submit("a", { email: email(n) }, { clientIp: ip });
      expect((await world.submit("a", { email: email(9) }, { clientIp: ip })).status).toBe(429);
      expect(
        (await world.submit("a", { email: email(10) }, { clientIp: "203.0.113.52" })).status,
      ).toBe(201);
      expect((await world.submit("b", { email: email(11) }, { clientIp: ip })).status).toBe(201);
    });

    it("IPv6: las direcciones de un mismo /64 comparten contador", async () => {
      const prefix = "2001:db8:aaaa:bbbb";
      for (const [n, host] of [
        [1, "1"],
        [2, "2"],
        [3, "3"],
      ] as const) {
        expect(
          (await world.submit("a", { email: email(n) }, { clientIp: `${prefix}::${host}` })).status,
        ).toBe(201);
      }
      expect(
        (
          await world.submit(
            "a",
            { email: email(4) },
            { clientIp: `${prefix}:cccc:dddd:eeee:ffff` },
          )
        ).status,
      ).toBe(429);
      expect(
        (await world.submit("a", { email: email(5) }, { clientIp: "2001:db8:aaaa:cccc::1" }))
          .status,
      ).toBe(201);
    });

    it("la ventana corre con el reloj inyectado: pasado el Retry-After la misma IP vuelve a poder enviar", async () => {
      const ip = "203.0.113.53";
      for (const n of [1, 2, 3]) await world.submit("a", { email: email(n) }, { clientIp: ip });
      const blocked = await world.submit("a", { email: email(4) }, { clientIp: ip });
      expect(blocked.status).toBe(429);
      world.h.clock.advance((retryAfter(blocked) + 1) * 1000);
      expect((await world.submit("a", { email: email(4) }, { clientIp: ip })).status).toBe(201);
    });

    it("el limite va ANTES de Turnstile: una IP agotada no gasta verificaciones de Cloudflare", async () => {
      const ip = "203.0.113.54";
      for (const n of [1, 2, 3]) await world.submit("a", { email: email(n) }, { clientIp: ip });
      world.turnstile.reset();
      const blocked = await world.submit(
        "a",
        { turnstileToken: FAKE_TURNSTILE_TOKENS.invalid },
        { clientIp: ip },
      );
      expect(blocked.status).toBe(429);
      expect(world.turnstile.calls).toEqual([]);
    });

    it("el honeypot responde ANTES del limite: no consume el cupo del visitante (ni lo bloquea)", async () => {
      const ip = "203.0.113.55";
      for (let i = 0; i < 5; i += 1) {
        const res = await world.submit("a", { website: "spam" }, { clientIp: ip });
        expect(res.status).toBe(200);
      }
      expect((await world.submit("a", { email: email(1) }, { clientIp: ip })).status).toBe(201);
    });

    it("la IP firmada es OBLIGATORIA: sin ella 422 en `clientIp` (despues de la firma), nunca se saltea el limite, y no se guarda nada", async () => {
      const res = await world.submit("a", {}, { clientIp: null });
      expect(res.status).toBe(422);
      expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(
        ((res.body as { errors: { field: string }[] }).errors ?? []).map((e) => e.field),
      ).toEqual(["clientIp"]);
      expect(await total("Contact")).toBe(0);
      expect(await total("OutboxJob")).toBe(0);
      // Una firma invalida sigue siendo 401 (la IP se pide despues de verificarla).
      expect((await world.submit("a", {}, { clientIp: null, signWith: "none" })).status).toBe(401);
    });
  });

  describe("por tenant", () => {
    it("superado el limite del tenant: 429 con Retry-After, y el otro tenant sigue funcionando", async () => {
      for (let i = 0; i < 8; i += 1) {
        expect((await world.submit("a", { website: "x" })).status).toBe(200);
      }
      const blocked = await world.submit("a", { website: "x" });
      expect(blocked.status).toBe(429);
      expect(retryAfter(blocked)).toBeGreaterThan(0);
      expect((await world.submit("b")).status).toBe(201);
    });

    it("un request con firma INVALIDA no gasta el cupo del tenant (la capa por tenant corre despues de la firma)", async () => {
      for (let i = 0; i < 12; i += 1) {
        expect((await world.submit("a", {}, { signWith: "none" })).status).toBe(401);
      }
      expect((await world.submit("a")).status).toBe(201);
    });
  });

  describe("por contacto (corta el correo masivo a un tercero)", () => {
    it("el mismo email, aunque cambie la IP: la tercera consulta es 429 y no se guarda ni se encola nada", async () => {
      expect(
        (await world.submit("a", { email: email(1) }, { clientIp: "198.51.100.1" })).status,
      ).toBe(201);
      expect(
        (await world.submit("a", { email: email(1) }, { clientIp: "198.51.100.2" })).status,
      ).toBe(201);
      const blocked = await world.submit("a", { email: email(1) }, { clientIp: "198.51.100.3" });
      expect(blocked.status).toBe(429);
      expect(ApiErrorResponseSchema.parse(blocked.body)).toMatchObject({ code: "RATE_LIMITED" });
      expect(retryAfter(blocked)).toBeGreaterThan(0);
      expect(await total("LeadActivity")).toBe(2);
      expect(await total("Consent")).toBe(2);
      // Otro email no esta limitado; el mismo email en otro tenant tampoco.
      expect((await world.submit("a", { email: email(2) })).status).toBe(201);
      expect((await world.submit("b", { email: email(1) })).status).toBe(201);
    });

    it("el mismo telefono tiene su propio contador: cambiar de email no lo esquiva", async () => {
      const phone = "0343 15 412 3456";
      expect((await world.submit("a", { email: email(1), phone })).status).toBe(201);
      expect((await world.submit("a", { email: email(2), phone })).status).toBe(201);
      expect((await world.submit("a", { email: email(3), phone })).status).toBe(429);
      // Sin telefono el visitante nuevo no se ve afectado.
      expect((await world.submit("a", { email: email(3) })).status).toBe(201);
    });

    it("las variantes de formato del MISMO email comparten contador (+etiqueta, mayusculas, puntos de gmail, googlemail)", async () => {
      expect((await world.submit("a", { email: "Victima+uno@Example.com" })).status).toBe(201);
      expect((await world.submit("a", { email: "victima+dos@example.com" })).status).toBe(201);
      expect((await world.submit("a", { email: "victima+tres@example.com" })).status).toBe(429);
      expect((await world.submit("a", { email: "pe.pe@gmail.com" })).status).toBe(201);
      expect((await world.submit("a", { email: "pepe+x@googlemail.com" })).status).toBe(201);
      expect((await world.submit("a", { email: "p.e.p.e+y@gmail.com" })).status).toBe(429);
      // En otro dominio los puntos SI distinguen (solo gmail los ignora).
      expect((await world.submit("a", { email: "pe.pe@example.org" })).status).toBe(201);
      expect((await world.submit("a", { email: "pepe@example.org" })).status).toBe(201);
    });

    it("las variantes de formato del MISMO telefono comparten contador (E.164)", async () => {
      for (const [n, phone] of [
        [1, "0343 15 412 3456"],
        [2, "+54 9 343 412-3456"],
        [3, "(0343) 154123456"],
      ] as const) {
        const res = await world.submit("a", { email: email(n), phone });
        expect(res.status, phone).toBe(n < 3 ? 201 : 429);
      }
    });

    it("vuelve a funcionar al pasar la ventana", async () => {
      await world.submit("a", { email: email(1) });
      await world.submit("a", { email: email(1) });
      const blocked = await world.submit("a", { email: email(1) });
      expect(blocked.status).toBe(429);
      world.h.clock.advance((retryAfter(blocked) + 1) * 1000);
      expect((await world.submit("a", { email: email(1) })).status).toBe(201);
    });
  });
});
