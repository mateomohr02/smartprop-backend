import { describe, expect, it, vi } from "vitest";
import { FakeMercadoPagoClient } from "../../integrations/mercadopago/index.js";
import { FakeClock } from "../../shared/clock/index.js";
import { createChargePreference, providerUnavailable, toChargeDto } from "./billing.charges.js";
import { buildChargeBackUrls } from "./billing.config.js";
import { cycleEnd, monthlyCycleEnd } from "./billing.payments.service.js";

const NOW = new Date("2026-11-11T12:00:00.000Z");
const row = (patch: Partial<Parameters<typeof toChargeDto>[0]> = {}) => ({
  id: "11111111-1111-4111-8111-111111111111",
  kind: "setup" as const,
  status: "pending" as const,
  billingCycle: "monthly" as const,
  amount: 333_330,
  currency: "ARS" as const,
  priceVariant: "list" as const,
  checkoutUrl: "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=p1",
  expiresAt: new Date("2026-11-18T12:00:00.000Z"),
  paidAt: null,
  createdAt: NOW,
  ...patch,
});

describe("toChargeDto · el link solo sale con el cobro pendiente Y vigente (reloj inyectado)", () => {
  it("pendiente y vigente: lleva el link; justo al vencer o vencido: null", () => {
    expect(toChargeDto(row(), "base", NOW).checkoutUrl).toMatch(/^https:/);
    const expiry = new Date("2026-11-18T12:00:00.000Z");
    expect(toChargeDto(row(), "base", new Date(expiry.getTime() - 1)).checkoutUrl).toMatch(
      /^https:/,
    );
    expect(toChargeDto(row(), "base", expiry).checkoutUrl).toBeNull();
    expect(toChargeDto(row(), "base", new Date(expiry.getTime() + 1)).checkoutUrl).toBeNull();
    // Sigue `pending` (el cron lo cierra): solo el link se oculta.
    expect(toChargeDto(row(), "base", new Date(expiry.getTime() + 1)).status).toBe("pending");
  });

  it("pagado, vencido, cancelado o bonificado nunca llevan link; un prorrateo no lleva variante", () => {
    for (const status of ["paid", "expired", "canceled", "waived"] as const) {
      const extra = status === "paid" ? { paidAt: NOW } : {};
      expect(toChargeDto(row({ status, ...extra }), "base", NOW).checkoutUrl, status).toBeNull();
    }
    const proration = toChargeDto(row({ kind: "proration", priceVariant: null }), "premium", NOW);
    expect(proration).toMatchObject({ kind: "proration", priceVariant: null, planSlug: "premium" });
  });

  it("paymentInProgress solo se informa con el cobro pendiente (false por defecto); en otro estado se omite", () => {
    expect(toChargeDto(row(), "base", NOW).paymentInProgress).toBe(false);
    expect(toChargeDto(row(), "base", NOW, true).paymentInProgress).toBe(true);
    for (const status of ["paid", "expired", "canceled", "waived"] as const) {
      const extra = status === "paid" ? { paidAt: NOW } : {};
      const dto = toChargeDto(row({ status, ...extra }), "base", NOW, true);
      expect(dto, status).not.toHaveProperty("paymentInProgress");
    }
  });

  it("un link guardado que no es de Mercado Pago no sale (el DTO lo rechaza)", () => {
    expect(() =>
      toChargeDto(row({ checkoutUrl: "https://evil.example.com/pay" }), "base", NOW),
    ).toThrow();
  });
});

describe("createChargePreference · monto cobrable y errores del proveedor", () => {
  const deps = () => {
    const provider = new FakeMercadoPagoClient();
    return {
      provider,
      deps: {
        provider,
        clock: new FakeClock(NOW),
        config: {
          backUrl: "https://smartbusiness.ar/smartprop/panel/billing",
          notificationUrl: null,
        },
      },
    };
  };
  const input = {
    chargeId: "11111111-1111-4111-8111-111111111111",
    title: "SmartProp",
    amount: 5_000,
    expiresAt: new Date("2026-11-13T12:00:00.000Z"),
  };

  it("un monto bajo el minimo cobrable NUNCA llega al proveedor", async () => {
    const { provider, deps: d } = deps();
    for (const amount of [0, 99, -1, 100.5]) {
      await expect(createChargePreference(d, { ...input, amount })).rejects.toMatchObject({
        statusCode: 422,
      });
    }
    expect(provider.calls).toEqual([]);
  });

  it("el rechazo o la caida del proveedor son 503 con mensaje fijo; un link invalido tambien", async () => {
    const { provider, deps: d } = deps();
    provider.preferenceMinimumAmount = 10_000;
    await expect(createChargePreference(d, input)).rejects.toMatchObject({
      statusCode: 503,
      message: providerUnavailable().message,
    });
    provider.preferenceMinimumAmount = null;
    provider.unavailable = true;
    await expect(createChargePreference(d, input)).rejects.toMatchObject({ statusCode: 503 });
    provider.unavailable = false;
    vi.spyOn(provider, "createPreference").mockResolvedValue({
      providerPreferenceId: "p-1",
      checkoutUrl: "https://evil.example.com/x",
    });
    await expect(createChargePreference(d, input)).rejects.toMatchObject({ statusCode: 503 });
  });

  it("manda la referencia chg:, la clave de idempotencia del cobro, el reloj inyectado y las URLs de retorno", async () => {
    const { provider, deps: d } = deps();
    await createChargePreference(d, input);
    const call = provider.callsTo("createPreference")[0];
    if (call?.method !== "createPreference") throw new Error("sin llamada");
    expect(call.input).toMatchObject({
      externalReference: `chg:${input.chargeId}`,
      idempotencyKey: `chg:${input.chargeId}`,
      validFrom: NOW,
      expiresAt: input.expiresAt,
      notificationUrl: null,
    });
    expect(call.input.backUrls.failure).toBe(
      "https://smartbusiness.ar/smartprop/panel/billing?resultado=fallido",
    );
  });
});

describe("buildChargeBackUrls y cycleEnd", () => {
  it("deriva exito, pendiente y fallido de la base, conservando la ruta", () => {
    expect(buildChargeBackUrls("https://smartbusiness.ar/smartprop/panel/billing")).toEqual({
      success: "https://smartbusiness.ar/smartprop/panel/billing?resultado=exito",
      pending: "https://smartbusiness.ar/smartprop/panel/billing?resultado=pendiente",
      failure: "https://smartbusiness.ar/smartprop/panel/billing?resultado=fallido",
    });
    expect(buildChargeBackUrls("https://x.example.com/p?a=1").success).toBe(
      "https://x.example.com/p?a=1&resultado=exito",
    );
  });

  it("cycleEnd: ultimo dia de un ciclo de N meses, sin pasarse de fin de mes", () => {
    expect(cycleEnd("2026-11-11", 1)).toBe("2026-12-10");
    expect(cycleEnd("2026-11-11", 3)).toBe("2027-02-10");
    expect(cycleEnd("2026-11-11", 6)).toBe("2027-05-10");
    expect(cycleEnd("2026-11-11", 12)).toBe("2027-11-10");
    expect(cycleEnd("2026-08-31", 6)).toBe("2027-02-27");
    expect(cycleEnd("2027-01-31", 1)).toBe("2027-02-27");
    expect(monthlyCycleEnd("2026-11-11")).toBe(cycleEnd("2026-11-11", 1));
  });
});
