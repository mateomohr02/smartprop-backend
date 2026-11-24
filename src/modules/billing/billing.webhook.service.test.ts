import type { ProviderPayment } from "@smartprop/shared";
import { describe, expect, it, vi } from "vitest";
import {
  FakeMercadoPagoClient,
  MercadoPagoUnavailableError,
} from "../../integrations/mercadopago/index.js";
import { CodedError } from "../../shared/http/errors.js";
import { FakeClock } from "../../shared/clock/index.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import type { ApplyResult, PaymentsService } from "./billing.payments.service.js";
import { createWebhookVerifier } from "./billing.routes.js";
import { createWebhookService } from "./billing.webhook.service.js";

const payment: ProviderPayment = {
  providerPaymentId: "pay-1",
  status: "approved",
  amount: 111_100,
  currency: "ARS",
  externalReference: "sub:11111111-1111-4111-8111-111111111111",
  providerSubscriptionId: "pre-1",
  createdAt: "2026-11-11T12:00:00.000Z",
  approvedAt: "2026-11-11T12:00:00.000Z",
};

const NOW = "2026-11-11T12:10:00.000Z";

function setup(options: { allowed?: boolean; result?: ApplyResult } = {}) {
  const provider = new FakeMercadoPagoClient();
  const clock = new FakeClock(NOW);
  provider.setPayment(payment);
  const apply = vi
    .fn<PaymentsService["applyProviderPayment"]>()
    .mockResolvedValue(options.result ?? { outcome: "applied", approved: true });
  const consume = vi.fn().mockResolvedValue({
    allowed: options.allowed ?? true,
    remaining: 1,
    retryAfter: 1,
  });
  const limiter = { consume, reset: vi.fn(), cleanupExpired: vi.fn() } as unknown as RateLimiter;
  const service = createWebhookService({
    payments: { applyProviderPayment: apply },
    provider,
    clock,
    limiter,
    config: { webhookReplayPerHour: 5 },
  });
  return { service, provider, apply, consume, clock };
}

const body = (extra: Record<string, unknown> = {}) => ({
  type: "payment",
  action: "payment.updated",
  data: { id: "pay-1" },
  ...extra,
});

describe("servicio del webhook de Mercado Pago (SEC-03)", () => {
  it("consulta el pago a la API ANTES de aplicarlo y aplica el pago consultado (no el cuerpo)", async () => {
    const { service, provider, apply } = setup();
    const result = await service.handle(
      body({ status: "approved", transaction_amount: 1 }),
      "pay-1",
    );
    expect(result).toEqual({ outcome: "applied" });
    expect(provider.calls).toEqual([{ method: "getPayment", id: "pay-1", kind: "payment" }]);
    expect(apply).toHaveBeenCalledTimes(1);
    // Se aplica exactamente lo que respondio la API, sin nada del cuerpo.
    expect(apply).toHaveBeenCalledWith(payment);
    expect(JSON.stringify(apply.mock.calls)).not.toContain('"transaction_amount":1');
  });

  it("un cobro recurrente se consulta como `authorized_payment`", async () => {
    const { service, provider } = setup();
    provider.setPaymentAs("authorized_payment", "ap-9", payment);
    await service.handle({ type: "subscription_authorized_payment", data: { id: "ap-9" } }, "ap-9");
    expect(provider.calls[0]).toEqual({
      method: "getPayment",
      id: "ap-9",
      kind: "authorized_payment",
    });
  });

  it("un cuerpo invalido es 400 sin consultar ni aplicar; un tipo desconocido es `ignored`", async () => {
    const { service, provider, apply } = setup();
    for (const bad of [
      null,
      undefined,
      "texto",
      5,
      [],
      {},
      { type: "payment" },
      { type: "payment", data: { id: "a b" } },
    ]) {
      await expect(service.handle(bad, "pay-1")).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(await service.handle({ type: "plan", data: { id: "pay-1" } }, "pay-1")).toEqual({
      outcome: "ignored",
    });
    expect(provider.calls).toEqual([]);
    expect(apply).not.toHaveBeenCalled();
  });

  it("el id del cuerpo debe coincidir con el de la URL firmada (sin distinguir mayusculas) o es 400", async () => {
    const { service, provider } = setup();
    provider.setPayment({ ...payment, providerPaymentId: "PAY-1" });
    for (const urlId of ["otro", null]) {
      const error = await service.handle(body(), urlId).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CodedError);
      expect((error as CodedError).statusCode).toBe(400);
    }
    await service.handle({ type: "payment", data: { id: "PAY-1" } }, "pay-1");
    expect(provider.calls).toHaveLength(1);
  });

  it("un pago que la API aun no devuelve (404) con una notificacion reciente se reintenta (503); pasada la ventana, unmatched", async () => {
    const { service, clock } = setup();
    const at = (isoUtc: string) => new Date(isoUtc);
    const call = (signedAt: Date | null) =>
      service.handle({ type: "payment", data: { id: "todavia-no" } }, "todavia-no", signedAt);
    // El reloj es 12:10:00. Firmada hace 0, 1 y 2 min 59 s: se reintenta.
    for (const signed of [
      "2026-11-11T12:10:00.000Z",
      "2026-11-11T12:09:00.000Z",
      "2026-11-11T12:07:01.000Z",
    ]) {
      await expect(call(at(signed))).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
    }
    // Sin `ts` se asume reciente.
    await expect(call(null)).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
    // Exactamente 3 minutos y mas: ya no se reintenta.
    expect(await call(at("2026-11-11T12:07:00.000Z"))).toEqual({ outcome: "unmatched" });
    // El reloj inyectado mueve la ventana: una notificacion de hace 1 minuto pasa a ser vieja tras 2 minutos mas.
    const signed = at("2026-11-11T12:09:00.000Z");
    await expect(call(signed)).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
    clock.advance(2 * 60_000);
    expect(await call(signed)).toEqual({ outcome: "unmatched" });
  });

  it("una repeticion que excede el tope se descarta SIN consultar a Mercado Pago ni aplicar", async () => {
    const { service, provider, apply, consume } = setup({ allowed: false });
    expect(await service.handle(body(), "pay-1")).toEqual({ outcome: "replay" });
    expect(provider.calls).toEqual([]);
    expect(apply).not.toHaveBeenCalled();
    // La clave del contador es la de `mercadoPagoWebhookKey` (tipo, accion e id): nunca un dato personal.
    expect(consume).toHaveBeenCalledWith(
      expect.objectContaining({ value: "mp:webhook:payment:payment.updated:pay-1", limit: 5 }),
    );
  });

  it("un pago que la API no conoce y cuya notificacion ya tiene mas de 3 minutos es `unmatched`; la suscripcion se consulta pero no se aplica", async () => {
    const { service, provider, apply } = setup();
    const signedAt = new Date("2026-11-11T12:06:00.000Z"); // 4 minutos antes del reloj
    expect(
      await service.handle(
        { type: "payment", data: { id: "desconocido" } },
        "desconocido",
        signedAt,
      ),
    ).toEqual({
      outcome: "unmatched",
    });
    expect(
      await service.handle({ type: "subscription_preapproval", data: { id: "pre-1" } }, "pre-1"),
    ).toEqual({
      outcome: "ignored",
    });
    expect(provider.callsTo("getSubscription")).toHaveLength(1);
    expect(apply).not.toHaveBeenCalled();
  });

  it("una falla transitoria de Mercado Pago se propaga (la ruta responde 503) sin aplicar nada", async () => {
    const { service, provider, apply } = setup();
    provider.unavailable = true;
    await expect(service.handle(body(), "pay-1")).rejects.toBeInstanceOf(
      MercadoPagoUnavailableError,
    );
    expect(apply).not.toHaveBeenCalled();
  });

  it("devuelve el resultado de la aplicacion (duplicado, inconsistencia...) para que Mercado Pago no reintente", async () => {
    for (const outcome of ["duplicate", "anomaly", "unmatched"] as const) {
      const { service } = setup({ result: { outcome, approved: false } });
      expect(await service.handle(body(), "pay-1")).toEqual({ outcome });
    }
  });
});

describe("verificador de la firma (middleware de la ruta)", () => {
  const run = (
    secrets: string[],
    query: Record<string, unknown>,
    headers: Record<string, string>,
  ) => {
    const next = vi.fn();
    createWebhookVerifier(secrets, new FakeClock("2026-11-11T12:00:00Z"))(
      { query, get: (name: string) => headers[name.toLowerCase()] } as never,
      {} as never,
      next,
    );
    return next.mock.calls[0]?.[0] as { statusCode?: number } | undefined;
  };

  it("sin secretos configurados rechaza TODO con 401 (falla cerrado)", () => {
    const error = run(
      [],
      { "data.id": "1" },
      { "x-signature": `ts=1,v1=${"a".repeat(64)}`, "x-request-id": "r" },
    );
    expect(error?.statusCode).toBe(401);
  });

  it("sin headers, con `data.id` repetido (arreglo) o con firma mal formada: 401", () => {
    expect(run(["secreto-de-prueba-largo"], { "data.id": "1" }, {})?.statusCode).toBe(401);
    expect(
      run(
        ["secreto-de-prueba-largo"],
        { "data.id": ["1", "2"] },
        { "x-signature": "x", "x-request-id": "r" },
      )?.statusCode,
    ).toBe(401);
  });
});
