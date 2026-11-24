import {
  CheckoutResultResponseSchema,
  BillingSubscriptionResponseSchema,
  type ProviderPayment,
  type ProviderSubscription,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeExportStorage } from "../../src/integrations/export-storage/index.js";
import { HttpMercadoPagoClient } from "../../src/integrations/mercadopago/index.js";
import { createErrorLogService } from "../../src/shared/errorlog/index.js";
import { runBillingLifecycle } from "../../src/worker/jobs/billing-lifecycle.js";
import { runBillingPendingPoll } from "../../src/worker/jobs/billing-pending-poll.js";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";

/**
 * D43 · residuales de la verificacion final: eco de la baja de la preaprobacion reemplazada, tenant sin ninguna preaprobacion activa,
 * prorrateo legado sin `referencePeriodEnd` y `MP_COLLECTOR_ID` con un `operation_type` que no es de cobro. Postgres real con RLS.
 */
describe("D43 · residuales de la verificacion final (Postgres real)", () => {
  let w: BillingWorld;
  const HOUR = 3_600_000;

  beforeAll(async () => {
    w = await startBillingWorld({
      billing: { checkoutPerTenantPerHour: 1000, checkoutPerUserPerHour: 1000 },
    });
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.reset();
    await w.signInRoot();
  });

  const errorLog = () => createErrorLogService({ sequelize: w.h.sequelize, clock: w.h.clock });
  const poll = () =>
    runBillingPendingPoll(
      { sequelize: w.h.sequelize, provider: w.provider, errorLog: errorLog() },
      w.h.clock,
      {},
    );
  const lifecycle = () =>
    runBillingLifecycle(
      { sequelize: w.h.sequelize, storage: new FakeExportStorage() },
      w.h.clock,
      {},
    );
  const checkout = (user: Parameters<BillingWorld["post"]>[0], body: object) =>
    w.post(user, "/api/v1/billing/checkout", body);
  const cancelPending = (user: Parameters<BillingWorld["post"]>[0]) =>
    request(w.app).delete("/api/v1/billing/pending-change").set(w.w.as(user));
  const outcome = (res: { body: { data?: { outcome?: string } } }): string | undefined =>
    res.body.data?.outcome;
  const alerts = async () => (await w.billingAlerts()).map((a) => a.errorType);
  const preapprovalHook = (id: string) =>
    w.webhook(id, { body: { type: "subscription_preapproval", action: "updated", data: { id } } });

  /** A (Premium) programa un downgrade a Base: la vigente (P1) y la nueva (P2, todavia `pending` en Mercado Pago). */
  const schedule = async () => {
    await w.seedProviderSubscription("a", "2026-11-21");
    const res = await checkout("ownerA", { planSlug: "base" }).expect(201);
    expect(CheckoutResultResponseSchema.parse(res.body).data?.kind).toBe("scheduled");
    const sub = await w.subscription("a");
    return {
      current: sub.providerSubscriptionId as string,
      pending: sub.pendingProviderSubscriptionId as string,
      subscriptionId: sub.id as string,
    };
  };
  const setRemote = (id: string, status: ProviderSubscription["status"], subscriptionId: string) =>
    w.provider.setSubscription({
      ...(w.provider.subscription(id) ?? {
        providerSubscriptionId: id,
        amount: 1,
        currency: "ARS",
        nextPaymentDay: null,
      }),
      status,
      externalReference: `sub:${subscriptionId}`,
    });
  const providerCancelledAt = async () =>
    (await w.subscription("a")).providerCancelledAt as Date | null;

  describe("1 · el eco `cancelled` de la preaprobacion que la API cancelo no es una baja de Mercado Pago", () => {
    it("el eco llega ANTES de que la fila apunte a la nueva (webhook): no marca, no alerta y la sincronizacion del monto sigue", async () => {
      const ids = await schedule();
      setRemote(ids.pending, "authorized", ids.subscriptionId);
      await preapprovalHook(ids.pending).expect(200); // cancela la vigente y la recuerda
      expect((await w.subscription("a")).supersededProviderSubscriptionId).toBe(ids.current);
      expect(w.provider.subscription(ids.current)?.status).toBe("cancelled");

      // Mercado Pago confirma la baja con su webhook `cancelled` de la vigente (la fila todavia la tiene como vigente).
      await preapprovalHook(ids.current).expect(200);
      expect(await providerCancelledAt()).toBeNull();
      expect(await alerts()).not.toContain("BillingProviderSubscriptionCancelled");
    });

    it("el eco llega DESPUES de que la nueva paso a ser la vigente: tampoco marca ni alerta", async () => {
      const ids = await schedule();
      setRemote(ids.pending, "authorized", ids.subscriptionId);
      await preapprovalHook(ids.pending).expect(200);
      // El primer cobro de la nueva la promueve a vigente.
      w.provider.setSubscription({
        ...w.provider.subscription(ids.pending)!,
        nextPaymentDay: "2026-12-21",
      });
      const first = await w.paymentFor("a", {
        providerSubscriptionId: ids.pending,
        amount: 111_100,
        providerPaymentId: "mp-pay-nueva-1",
      });
      expect(outcome(await w.deliver(first))).toBe("applied");
      expect((await w.subscription("a")).providerSubscriptionId).toBe(ids.pending);

      await preapprovalHook(ids.current).expect(200);
      expect(await providerCancelledAt()).toBeNull();
      expect(await alerts()).not.toContain("BillingProviderSubscriptionCancelled");
    });

    it("si la cancelo el cron (no el webhook) tambien se recuerda y su eco no marca nada", async () => {
      const ids = await schedule();
      setRemote(ids.pending, "authorized", ids.subscriptionId);
      await poll();
      expect(w.provider.subscription(ids.current)?.status).toBe("cancelled");
      expect((await w.subscription("a")).supersededProviderSubscriptionId).toBe(ids.current);
      await preapprovalHook(ids.current).expect(200);
      expect(await providerCancelledAt()).toBeNull();
      expect(await alerts()).not.toContain("BillingProviderSubscriptionCancelled");
    });

    it("una baja REAL de Mercado Pago de la vigente (no reemplazada) sigue marcando y alertando", async () => {
      await w.seedProviderSubscription("a", "2026-11-21");
      const current = w.h.seed.a.providerSubscriptionId;
      setRemote(current, "cancelled", w.h.seed.a.subscriptionId);
      await preapprovalHook(current).expect(200);
      expect(await providerCancelledAt()).not.toBeNull();
      expect(await alerts()).toContain("BillingProviderSubscriptionCancelled");
    });
  });

  describe("2 · la nueva se cancela despues de haber cancelado la vigente: sin cobro automatico", () => {
    const supersede = async () => {
      const ids = await schedule();
      setRemote(ids.pending, "authorized", ids.subscriptionId);
      await preapprovalHook(ids.pending).expect(200);
      expect(await alerts()).not.toContain("BillingNoActiveProviderSubscription");
      return ids;
    };

    it("un downgrade normal no alerta (la nueva sigue pendiente) y el panel sigue mostrando el proximo cobro", async () => {
      await supersede();
      await poll();
      expect(await alerts()).not.toContain("BillingNoActiveProviderSubscription");
      const dto = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(dto.nextCharge).not.toBeNull();
      expect(dto.pendingPlanSlug).toBe("base");
    });

    it("Mercado Pago cancela la nueva: alerta BillingNoActiveProviderSubscription, no se rearma nada y el panel no promete un proximo cobro", async () => {
      const ids = await supersede();
      setRemote(ids.pending, "cancelled", ids.subscriptionId);
      await preapprovalHook(ids.pending).expect(200);
      expect(await alerts()).toContain("BillingNoActiveProviderSubscription");
      const before = w.provider.callsTo("createSubscription").length;
      await poll();
      expect(w.provider.callsTo("createSubscription")).toHaveLength(before); // no se rearma

      const sub = await w.subscription("a");
      expect(sub).toMatchObject({
        pendingProviderSubscriptionId: null,
        providerSubscriptionId: ids.current,
        currentPeriodEnd: "2026-11-20",
      });
      const dto = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(dto).toMatchObject({ nextCharge: null, pendingPlanSlug: null, overdue: null });
      expect(dto.currentPeriodEnd).toBe("2026-11-20");
    });

    it("al vencer el periodo el panel muestra la mora (D43.7) y se regulariza con un checkout nuevo", async () => {
      const ids = await supersede();
      setRemote(ids.pending, "cancelled", ids.subscriptionId);
      await preapprovalHook(ids.pending).expect(200);
      w.h.clock.set("2026-11-21T12:00:00Z");
      await lifecycle();
      expect(await w.tenantStatus("a")).toBe("past_due");
      const dto = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(dto.tenantStatus).toBe("past_due");
      expect(dto.overdue).not.toBeNull();
      expect(dto.notices.length).toBeGreaterThan(0);
      const regularize = await checkout("ownerA", { planSlug: "base" });
      expect(regularize.status).toBe(201);
      expect(CheckoutResultResponseSchema.parse(regularize.body).data?.kind).toBe("subscription");
    });

    it("el titular cancela el cambio pendiente (DELETE) tras haberse cancelado la vigente: el cron lo detecta y alerta", async () => {
      await supersede();
      await cancelPending("ownerA").expect(200);
      await poll();
      expect(await alerts()).toContain("BillingNoActiveProviderSubscription");
    });

    it("el cron descarta una preaprobacion pendiente que Mercado Pago ya no tiene y alerta con la vigente cancelada", async () => {
      const ids = await supersede();
      setRemote(ids.pending, "cancelled", ids.subscriptionId);
      await poll();
      expect(await alerts()).toContain("BillingNoActiveProviderSubscription");
      expect((await w.subscription("a")).pendingProviderSubscriptionId).toBeNull();
    });
  });

  describe("3 · prorrateo LEGADO sin referencePeriodEnd (creado antes de la migracion 060)", () => {
    const chargeRow = async () =>
      (
        await w.q<{ id: string; createdAt: Date; expiresAt: Date; status: string }>(
          `SELECT "id","createdAt","expiresAt","status" FROM "Charge"
            WHERE "tenantId" = $1 AND "kind" = 'proration'`,
          [w.tenantId.b],
        )
      )[0]!;
    const payOf = (chargeId: string, amount: number): ProviderPayment => ({
      providerPaymentId: `mp-pay-legado-${chargeId.slice(0, 6)}`,
      status: "approved",
      amount,
      currency: "ARS",
      externalReference: `chg:${chargeId}`,
      providerSubscriptionId: null,
      createdAt: w.h.clock.now().toISOString(),
      approvedAt: w.h.clock.now().toISOString(),
    });

    it("sin periodo de referencia NO se compara: se aplica como antes aunque el periodo se haya renovado; la ventana es la del link (<= 48 h)", async () => {
      await w.setPeriodEnd("b", "2026-11-11");
      await w.seedProviderSubscription("b", "2026-12-12");
      const dto = CheckoutResultResponseSchema.parse(
        (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
      ).data!;
      if (dto.kind !== "proration") throw new Error("prorrateo");
      // Estado heredado: el cobro se creo antes de la 060.
      await w.q(`UPDATE "Charge" SET "referencePeriodEnd" = NULL WHERE "id" = $1`, [dto.chargeId]);
      const charge = await chargeRow();
      // El link nunca vive mas de 48 h desde su creacion: esa es la ventana maxima del residual.
      expect(charge.expiresAt.getTime() - charge.createdAt.getTime()).toBeLessThanOrEqual(
        48 * HOUR,
      );

      expect(outcome(await w.deliver(await w.paymentFor("b")))).toBe("applied"); // renovacion
      const renewed = (await w.subscription("b")).currentPeriodEnd as string;
      expect(renewed > "2026-11-11").toBe(true);
      expect(outcome(await w.deliver(payOf(dto.chargeId, dto.amount)))).toBe("applied");
      expect((await w.subscription("b")).planId).toBe(w.h.seed.plans.premium);
      expect(await alerts()).not.toContain("BillingChargeStale");
    });

    it("pasadas las 48 h el mismo pago queda retenido por el vencimiento del link (charge_closed), con o sin periodo de referencia", async () => {
      await w.seedProviderSubscription("b", "2026-11-21");
      const dto = CheckoutResultResponseSchema.parse(
        (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
      ).data!;
      if (dto.kind !== "proration") throw new Error("prorrateo");
      await w.q(`UPDATE "Charge" SET "referencePeriodEnd" = NULL WHERE "id" = $1`, [dto.chargeId]);
      w.h.clock.advance(49 * HOUR);
      const late = await w.deliver(payOf(dto.chargeId, dto.amount));
      expect(outcome(late)).toBe("anomaly");
      expect(await alerts()).toContain("BillingChargeClosed");
      expect((await w.subscription("b")).planId).toBe(w.h.seed.plans.base);
    });
  });
});

/** M7 · integracion con el cliente REAL (fetch inyectado: nunca llama a Mercado Pago) y `MP_COLLECTOR_ID` definido. */
describe("D43 · MP_COLLECTOR_ID con el cliente real (Postgres real)", () => {
  const COLLECTOR = "5550001";
  const bodies = new Map<string, unknown>();
  let w: BillingWorld;
  let errors: ReturnType<typeof createErrorLogService> | null = null;

  const fetchImpl = (input: string | URL | Request): Promise<Response> => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    const body = bodies.get(path);
    return Promise.resolve(
      body === undefined
        ? new Response(null, { status: 404 })
        : new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
    );
  };

  beforeAll(async () => {
    const apiProvider = new HttpMercadoPagoClient({
      accessToken: "TEST-token-falso",
      fetchImpl: fetchImpl as typeof fetch,
      collectorId: COLLECTOR,
      onPolicyReject: () => {
        void errors?.recordError({
          source: "api",
          errorType: "BillingPaymentForeign",
          message:
            "Mercado Pago informo un pago de otra cuenta vendedora o de un tipo de operacion que no es un cobro: no se aplico; revisar",
          route: "billing:payment-policy",
        });
      },
    });
    w = await startBillingWorld({ apiProvider });
    errors = createErrorLogService({ sequelize: w.h.sequelize, clock: w.h.clock });
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    bodies.clear();
    await w.reset();
  });

  const rawPayment = (patch: Record<string, unknown> = {}) => {
    const now = w.h.clock.now().toISOString();
    return {
      id: 7001,
      status: "approved",
      transaction_amount: 2222,
      currency_id: "ARS",
      external_reference: `sub:${w.h.seed.a.subscriptionId}`,
      date_created: now,
      date_approved: now,
      collector_id: Number(COLLECTOR),
      operation_type: "regular_payment",
      metadata: { preapproval_id: w.h.seed.a.providerSubscriptionId },
      ...patch,
    };
  };
  const serve = (patch: Record<string, unknown> = {}) => {
    bodies.set("/v1/payments/7001", rawPayment(patch));
    bodies.set(`/preapproval/${w.h.seed.a.providerSubscriptionId}`, {
      id: w.h.seed.a.providerSubscriptionId,
      status: "authorized",
      external_reference: `sub:${w.h.seed.a.subscriptionId}`,
      next_payment_date: "2026-12-21T12:00:00.000Z",
      auto_recurring: { transaction_amount: 2222, currency_id: "ARS" },
    });
  };
  const alerts = async () => (await w.billingAlerts()).map((a) => a.errorType);
  const outcome = (res: { body: { data?: { outcome?: string } } }): string | undefined =>
    res.body.data?.outcome;
  const foreign = async () =>
    (
      await w.q<{ errorType: string }>(
        `SELECT "errorType" FROM "ErrorLog" WHERE "errorType" = 'BillingPaymentForeign'`,
      )
    ).length;
  /** El aviso de la politica es "dispara y olvida": se espera (consultando) a que quede registrado. */
  const untilForeign = async (expected: number): Promise<void> => {
    for (let attempt = 0; attempt < 200 && (await foreign()) < expected; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const staleTs = () => String(Math.floor(w.h.clock.now().getTime() / 1000) - 240);
  const payments = async () => (await w.payments("a")).map((p) => p.providerPaymentId);

  it("un operation_type que no es de cobro (money_transfer) no se aplica, no deja pago y avisa", async () => {
    serve({ operation_type: "money_transfer" });
    const before = (await w.subscription("a")).currentPeriodEnd;
    const res = await w.webhook("7001", { ts: staleTs() });
    expect([res.status, outcome(res)]).toEqual([200, "unmatched"]);
    await untilForeign(1);
    expect(await foreign()).toBe(1);
    expect(await payments()).not.toContain("7001");
    expect((await w.subscription("a")).currentPeriodEnd).toBe(before);
  });

  it("una notificacion reciente de un pago descartado se reintenta (503) y no aplica nada", async () => {
    serve({ operation_type: "payout" });
    expect((await w.webhook("7001")).status).toBe(503);
    expect(await payments()).not.toContain("7001");
  });

  it("de otra cuenta vendedora (collector_id distinto) tampoco se aplica y avisa", async () => {
    serve({ collector_id: 999 });
    const res = await w.webhook("7001", { ts: staleTs() });
    expect(outcome(res)).toBe("unmatched");
    await untilForeign(1);
    expect(await foreign()).toBe(1);
    expect(await payments()).not.toContain("7001");
  });

  it("un cobro de la cuenta correcta y de tipo recurring_payment o regular_payment se aplica", async () => {
    for (const [index, type] of ["regular_payment", "recurring_payment"].entries()) {
      bodies.clear();
      const id = 7100 + index;
      const now = w.h.clock.now().toISOString();
      bodies.set(`/v1/payments/${String(id)}`, {
        ...rawPayment({ operation_type: type }),
        id,
        date_created: now,
        date_approved: now,
      });
      bodies.set(`/preapproval/${w.h.seed.a.providerSubscriptionId}`, {
        id: w.h.seed.a.providerSubscriptionId,
        status: "authorized",
        external_reference: `sub:${w.h.seed.a.subscriptionId}`,
        next_payment_date: "2026-12-21T12:00:00.000Z",
        auto_recurring: { transaction_amount: 2222, currency_id: "ARS" },
      });
      const res = await w.webhook(String(id));
      expect([res.status, outcome(res), type]).toEqual([200, "applied", type]);
    }
    expect(await foreign()).toBe(0);
    expect(await alerts()).toEqual([]);
  });
});
