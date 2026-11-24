import {
  BillingSubscriptionResponseSchema,
  CancelPendingChangeResponseSchema,
  ChargeListResponseSchema,
  ChargeResponseSchema,
  CheckoutResultResponseSchema,
  PLAN_FEATURES,
  PlanListResponseSchema,
  type ProviderPayment,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_SETUP_PRICES, testCyclePrice } from "../../src/db/seeds/seed-plans.js";
import { createErrorLogService } from "../../src/shared/errorlog/index.js";
import { runBillingPendingPoll } from "../../src/worker/jobs/billing-pending-poll.js";
import { reconcilePayments } from "../../src/worker/jobs/reconcile-payments.js";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";
import { diffSnapshots, snapshotTenant } from "../../test-utils/isolation-world.js";

/**
 * D43 · cobro de configuracion con Checkout Pro, periodos de contratacion, upgrade prorrateado, cambios programados,
 * aprobacion demorada y cron de pendientes. Postgres real con RLS y Mercado Pago FALSO; el reloj es el inyectado
 * (2026-11-11 12:00 UTC; A y B en Cordoba con el periodo pagado hasta 2026-11-20).
 */
describe("D43 · cobros de configuracion, periodos y cambios de plan (Postgres real)", () => {
  let w: BillingWorld;
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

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
  const poll = (tenantIds?: string[]) =>
    runBillingPendingPoll(
      { sequelize: w.h.sequelize, provider: w.provider, errorLog: errorLog() },
      w.h.clock,
      tenantIds ? { tenantIds } : {},
    );
  const reconcile = () =>
    reconcilePayments(
      { sequelize: w.h.sequelize, provider: w.provider, errorLog: errorLog() },
      w.h.clock,
    );
  const checkout = (user: Parameters<BillingWorld["post"]>[0], body: object) =>
    w.post(user, "/api/v1/billing/checkout", body);
  const featuresOf = async (tenant: "a" | "b"): Promise<string[]> =>
    ((await w.subscription(tenant)).featuresSnapshot as { features: string[] }).features;
  const outcome = (res: { body: { data: { outcome: string } } }): string => res.body.data.outcome;
  const charges = (tenant: "a" | "b") =>
    w.q<{
      id: string;
      kind: string;
      status: string;
      amount: number;
      expiresAt: Date | null;
      providerPreferenceId: string | null;
      waivedReason: string | null;
    }>(
      `SELECT * FROM "Charge" WHERE "tenantId" = $1 ORDER BY "createdAt", ("status" = 'pending'), "id"`,
      [w.tenantId[tenant]],
    );
  /** Un tenant que todavia no pago ni se le bonifico la configuracion. */
  const withoutSetup = async (tenant: "a" | "b"): Promise<void> => {
    await w.q(`DELETE FROM "Charge" WHERE "tenantId" = $1`, [w.tenantId[tenant]]);
  };
  const withoutSubscription = async (tenant: "a" | "b"): Promise<void> => {
    await w.q(`DELETE FROM "Payment" WHERE "tenantId" = $1`, [w.tenantId[tenant]]);
    await w.q(`DELETE FROM "Subscription" WHERE "tenantId" = $1`, [w.tenantId[tenant]]);
  };
  const setupUrl = (tenant: "a" | "b") =>
    `/api/v1/admin/tenants/${w.tenantId[tenant]}/setup-charge`;
  const createSetup = (tenant: "a" | "b", slug: "base" | "premium", variant: "list" | "call") =>
    w.admin("post", setupUrl(tenant), { planId: w.h.seed.plans[slug], variant });
  /** Un pago de un cobro (`chg:<id>`) tal como lo devolveria la API de Mercado Pago. */
  const chargePayment = (chargeId: string, overrides: Partial<ProviderPayment> = {}) => {
    const charge = [...w.provider.preferences.values()].find(
      (p) => p.input.externalReference === `chg:${chargeId}`,
    );
    const now = w.h.clock.now().toISOString();
    return {
      providerPaymentId: `mp-pay-chg-${chargeId.slice(0, 8)}-${String(Math.random()).slice(2, 8)}`,
      status: "approved" as const,
      amount: charge?.input.amount ?? 0,
      currency: "ARS" as const,
      externalReference: `chg:${chargeId}`,
      providerSubscriptionId: null,
      createdAt: now,
      approvedAt: now,
      ...overrides,
    } satisfies ProviderPayment;
  };
  const alerts = async () => (await w.billingAlerts()).map((a) => a.errorType);
  const cancelPending = (user: Parameters<BillingWorld["post"]>[0] | null) => {
    const req = request(w.app).delete("/api/v1/billing/pending-change");
    return user ? req.set(w.w.as(user)) : req;
  };

  describe("cobro de la configuracion (backoffice)", () => {
    it("genera el link con el monto del SERVIDOR, la variante y el vencimiento por regla (48 h llamada, 7 dias lista)", async () => {
      await withoutSetup("b");
      const res = await createSetup("b", "premium", "call").expect(201);
      const dto = ChargeResponseSchema.parse(res.body).data!;
      expect(dto).toMatchObject({
        kind: "setup",
        status: "pending",
        planSlug: "premium",
        billingCycle: "monthly",
        amount: TEST_SETUP_PRICES.premium.call,
        currency: "ARS",
        priceVariant: "call",
        paidAt: null,
      });
      expect(dto.expiresAt).toBe("2026-11-13T12:00:00.000Z");
      expect(dto.checkoutUrl).toMatch(/^https:\/\/www\.mercadopago\.com\.ar\//);
      const preference = [...w.provider.preferences.values()][0]!.input;
      expect(preference).toMatchObject({
        externalReference: `chg:${dto.id}`,
        amount: TEST_SETUP_PRICES.premium.call,
        currency: "ARS",
        idempotencyKey: `chg:${dto.id}`,
        statementDescriptor: "SMARTPROP",
      });
      expect(preference.expiresAt.toISOString()).toBe("2026-11-13T12:00:00.000Z");
      expect(preference.backUrls.success).toContain("resultado=exito");
      expect(preference.externalReference).not.toContain(w.tenantId.b);

      const list = await createSetup("b", "base", "list").expect(201);
      expect(ChargeResponseSchema.parse(list.body).data).toMatchObject({
        amount: TEST_SETUP_PRICES.base.list,
        priceVariant: "list",
        expiresAt: "2026-11-18T12:00:00.000Z",
      });
    });

    it("un solo cobro de configuracion pendiente: generar otro cancela el anterior (y vence su link en Mercado Pago)", async () => {
      await withoutSetup("b");
      const first = ChargeResponseSchema.parse(
        (await createSetup("b", "base", "list").expect(201)).body,
      ).data!;
      const second = ChargeResponseSchema.parse(
        (await createSetup("b", "base", "call").expect(201)).body,
      ).data!;
      const rows = await charges("b");
      expect(rows.map((row) => [row.id, row.status])).toEqual([
        [first.id, "canceled"],
        [second.id, "pending"],
      ]);
      const expired = [...w.provider.preferences.entries()].filter(([, p]) => p.expired);
      expect(expired).toHaveLength(1);
      expect(expired[0]![1].input.externalReference).toBe(`chg:${first.id}`);
    });

    it("el cuerpo es estricto y el monto no se elige: un monto, un tenantId o un plan que no existe se rechazan", async () => {
      await withoutSetup("b");
      for (const body of [
        { planId: w.h.seed.plans.base, variant: "list", amount: 1 },
        { planId: w.h.seed.plans.base, variant: "list", tenantId: w.tenantId.a },
        { planId: w.h.seed.plans.base, variant: "gratis" },
        { planId: "no-es-un-uuid", variant: "list" },
      ]) {
        expect((await w.admin("post", setupUrl("b"), body)).status, JSON.stringify(body)).toBe(422);
      }
      const gone = await w.admin("post", setupUrl("b"), {
        planId: "11111111-1111-4111-8111-111111111111",
        variant: "list",
      });
      expect(gone.status).toBe(422);
      expect(gone.body.code).toBe("PLAN_NOT_FOUND");
      expect(w.provider.calls).toEqual([]);
    });

    it("un plan no vendible, sin precio mensual en PlanPrice o con arancel 0 o bajo el minimo NO genera link (422)", async () => {
      await withoutSetup("b");
      const notSellable = await w.admin("post", setupUrl("b"), {
        planId: w.h.seed.plans.pro,
        variant: "list",
      });
      expect([notSellable.status, notSellable.body.code]).toEqual([422, "PLAN_NOT_SELLABLE"]);

      await w.q(`DELETE FROM "PlanPrice" WHERE "billingCycle" = 'monthly' AND "planId" = $1`, [
        w.h.seed.plans.base,
      ]);
      expect((await createSetup("b", "base", "list")).body.code).toBe("PLAN_NOT_SELLABLE");
      await w.reset();
      await w.signInRoot();
      await withoutSetup("b");

      for (const amount of [0, 99]) {
        await w.q(`UPDATE "Plan" SET "setupListAmount" = $2 WHERE "id" = $1`, [
          w.h.seed.plans.base,
          amount,
        ]);
        const res = await createSetup("b", "base", "list");
        expect([res.status, res.body.code], String(amount)).toEqual([422, "VALIDATION_ERROR"]);
      }
      expect(w.provider.callsTo("createPreference")).toEqual([]);
      expect(await charges("b")).toEqual([]);
    });

    it("Mercado Pago caido o que rechaza el monto: 503, no se guarda nada y el link anterior sigue pendiente", async () => {
      await withoutSetup("b");
      const first = ChargeResponseSchema.parse(
        (await createSetup("b", "base", "list").expect(201)).body,
      ).data!;
      w.provider.unavailable = true;
      expect((await createSetup("b", "base", "call")).status).toBe(503);
      w.provider.unavailable = false;
      w.provider.preferenceMinimumAmount = TEST_SETUP_PRICES.base.call + 1;
      const rejected = await createSetup("b", "base", "call");
      expect(rejected.status).toBe(503);
      expect(rejected.body.message).toBe("Servicio no disponible");
      expect((await charges("b")).map((row) => [row.id, row.status])).toEqual([
        [first.id, "pending"],
      ]);
    });

    it("un link que Mercado Pago devuelve fuera de https o de su dominio no se guarda (503)", async () => {
      await withoutSetup("b");
      const spy = vi.spyOn(w.provider, "createPreference");
      try {
        for (const checkoutUrl of [
          "http://www.mercadopago.com.ar/x",
          "https://evil.example.com/pay",
          "https://user:pass@www.mercadopago.com.ar/x",
          "https://www.mercadopago.com.ar:8443/x",
        ]) {
          spy.mockResolvedValue({ providerPreferenceId: "pref-x", checkoutUrl });
          expect((await createSetup("b", "base", "list")).status, checkoutUrl).toBe(503);
        }
      } finally {
        spy.mockRestore();
      }
      expect(await charges("b")).toEqual([]);
    });

    it("bonificar: pasa el cobro pendiente a waived; el motivo queda SOLO en Charge.waivedReason y el AuditLog no lo lleva", async () => {
      await withoutSetup("b");
      const pending = ChargeResponseSchema.parse(
        (await createSetup("b", "base", "list").expect(201)).body,
      ).data!;
      const reason = "Piloto sin costo acordado con Maria Perez";
      const res = await w.admin("post", `${setupUrl("b")}/waive`, { reason }).expect(200);
      const dto = ChargeResponseSchema.parse(res.body).data!;
      expect(dto).toMatchObject({ id: pending.id, status: "waived", checkoutUrl: null });
      const [row] = await charges("b");
      expect(row).toMatchObject({ status: "waived", waivedReason: reason });
      // El link se vence en Mercado Pago.
      expect([...w.provider.preferences.values()].every((p) => p.expired)).toBe(true);
      const audit = await w.q<{ action: string; entityId: string }>(
        `SELECT * FROM "AuditLog" WHERE "action" IN ('admin.charge.create','admin.charge.waive') ORDER BY "createdAt"`,
      );
      expect(audit.map((a) => [a.action, a.entityId])).toEqual([
        ["admin.charge.create", pending.id],
        ["admin.charge.waive", pending.id],
      ]);
      const text = JSON.stringify(audit);
      expect(text).not.toContain("Maria");
      expect(text).not.toContain(reason);
      expect(text).not.toContain("mercadopago");
      expect(JSON.stringify(await w.q(`SELECT * FROM "ErrorLog"`))).not.toContain("Maria");
      // Ya bonificada: ni otro link ni otra bonificacion.
      expect((await createSetup("b", "base", "list")).status).toBe(409);
      expect((await w.admin("post", `${setupUrl("b")}/waive`, { reason })).status).toBe(409);
    });

    it("bonificar sin cobro previo registra uno waived (plan vendible mas bajo); el motivo se valida", async () => {
      await withoutSetup("b");
      expect((await w.admin("post", `${setupUrl("b")}/waive`, { reason: "x" })).status).toBe(422);
      expect(
        (await w.admin("post", `${setupUrl("b")}/waive`, { reason: "ok motivo", amount: 1 }))
          .status,
      ).toBe(422);
      const res = await w.admin("post", `${setupUrl("b")}/waive`, { reason: "Piloto" }).expect(200);
      expect(ChargeResponseSchema.parse(res.body).data).toMatchObject({
        status: "waived",
        planSlug: "base",
        priceVariant: "list",
      });
      expect(w.provider.calls).toEqual([]);
    });

    it("lista los cobros del tenant (GET /admin/tenants/:id/charges); un tenant inexistente es 404; el panel no entra al backoffice", async () => {
      const list = ChargeListResponseSchema.parse(
        (await w.admin("get", `/api/v1/admin/tenants/${w.tenantId.a}/charges`).expect(200)).body,
      ).data!;
      expect(list.items.map((c) => [c.kind, c.status])).toEqual([["setup", "paid"]]);
      // Ni el marcador de B aparece en la respuesta de A.
      expect(JSON.stringify(list)).not.toContain(w.h.seed.b.chargeId);
      expect(
        (await w.admin("get", "/api/v1/admin/tenants/11111111-1111-4111-8111-111111111111/charges"))
          .status,
      ).toBe(404);
      expect((await w.admin("get", "/api/v1/admin/tenants/no-uuid/charges")).status).toBe(404);
      expect((await w.get("ownerA", `/api/v1/admin/tenants/${w.tenantId.a}/charges`)).status).toBe(
        403,
      );
      expect(
        (await w.post("ownerA", setupUrl("a"), { planId: w.h.seed.plans.base, variant: "list" }))
          .status,
      ).toBe(403);
    });
  });

  describe("alta de la suscripcion: exige la configuracion y respeta el periodo", () => {
    it("sin configuracion pagada ni bonificada: 409 SETUP_REQUIRED y no se llama a Mercado Pago; bonificada, el alta sigue", async () => {
      await withoutSubscription("b");
      await withoutSetup("b");
      const blocked = await checkout("ownerB", { planSlug: "base" }).expect(409);
      expect(blocked.body.code).toBe("SETUP_REQUIRED");
      expect(w.provider.calls).toEqual([]);
      // Un link pendiente tampoco alcanza.
      await createSetup("b", "base", "list").expect(201);
      expect((await checkout("ownerB", { planSlug: "base" })).body.code).toBe("SETUP_REQUIRED");
      await w.admin("post", `${setupUrl("b")}/waive`, { reason: "Acuerdo comercial" }).expect(200);
      await checkout("ownerB", { planSlug: "base" }).expect(201);
    });

    it("alta semestral: el precio sale de PlanPrice, la frecuencia es 6 meses y, pagada, el periodo cubre un ciclo de 6 meses", async () => {
      await withoutSubscription("b");
      const res = await checkout("ownerB", {
        planSlug: "premium",
        billingCycle: "semiannual",
      }).expect(201);
      expect(CheckoutResultResponseSchema.parse(res.body).data).toMatchObject({
        kind: "subscription",
        provider: "mercadopago",
      });
      const price = testCyclePrice(222_200, "semiannual");
      expect(w.provider.created[0]).toMatchObject({
        amount: price,
        frequencyMonths: 6,
        startsAt: null,
      });
      expect(await w.subscription("b")).toMatchObject({
        pendingBillingCycle: "semiannual",
        pendingPriceSnapshot: price,
        billingCycle: "semiannual",
      });
      w.provider.setSubscription({
        ...w.provider.subscription("fake-preapproval-1")!,
        status: "authorized",
        nextPaymentDay: "2027-05-11",
      });
      const sub = await w.subscription("b");
      const payment = {
        providerPaymentId: "mp-pay-alta-semestral",
        status: "approved" as const,
        amount: price,
        currency: "ARS" as const,
        externalReference: `sub:${String(sub.id)}`,
        providerSubscriptionId: "fake-preapproval-1",
        createdAt: w.h.clock.now().toISOString(),
        approvedAt: w.h.clock.now().toISOString(),
      };
      expect(outcome(await w.deliver(payment))).toBe("applied");
      expect(await w.subscription("b")).toMatchObject({
        billingCycle: "semiannual",
        priceSnapshot: price,
        pendingBillingCycle: null,
        currentPeriodEnd: "2027-05-10",
      });
      expect(await featuresOf("b")).toEqual([...PLAN_FEATURES.premium]);
    });

    it("un periodo sin precio cargado para el plan es 422 y nada se llama; el ciclo invalido tambien", async () => {
      await w.q(`DELETE FROM "PlanPrice" WHERE "billingCycle" = 'annual' AND "planId" = $1`, [
        w.h.seed.plans.premium,
      ]);
      const res = await checkout("ownerA", { planSlug: "premium", billingCycle: "annual" });
      expect([res.status, res.body.code]).toEqual([422, "PLAN_NOT_SELLABLE"]);
      expect(
        (await checkout("ownerA", { planSlug: "premium", billingCycle: "weekly" })).status,
      ).toBe(422);
      expect(w.provider.calls).toEqual([]);
    });
  });

  describe("pago de la configuracion (webhook, aprobacion demorada y cron)", () => {
    let chargeId: string;
    beforeEach(async () => {
      await withoutSetup("b");
      chargeId = ChargeResponseSchema.parse(
        (await createSetup("b", "base", "list").expect(201)).body,
      ).data!.id;
    });

    it("pago aprobado por el monto exacto: el cobro pasa a paid, se registra el Payment del cobro y el webhook repetido no cambia nada", async () => {
      const payment = chargePayment(chargeId);
      expect(outcome(await w.deliver(payment))).toBe("applied");
      const [row] = await charges("b");
      expect(row).toMatchObject({ status: "paid" });
      const payments = (await w.payments("b")).filter((p) => p.chargeId === chargeId);
      expect(payments).toHaveLength(1);
      expect(payments[0]).toMatchObject({
        subscriptionId: null,
        providerPaymentId: payment.providerPaymentId,
        status: "approved",
        amount: TEST_SETUP_PRICES.base.list,
        appliedKey: `mp:payment:${payment.providerPaymentId}:approved`,
      });
      // Replay: idempotente.
      expect(outcome(await w.deliver(payment))).toBe("duplicate");
      expect((await w.payments("b")).filter((p) => p.chargeId === chargeId)).toHaveLength(1);
      expect(await alerts()).toEqual([]);
      // El alta ya no exige nada mas.
      await withoutSubscription("b");
      await checkout("ownerB", { planSlug: "base" }).expect(201);
    });

    it("solo approved cambia estados: pending, in_process, rejected y cancelled se registran sin tocar el cobro", async () => {
      for (const status of ["pending", "rejected", "cancelled"] as const) {
        const payment = chargePayment(chargeId, { status, approvedAt: null });
        expect(outcome(await w.deliver(payment)), status).toBe("applied");
        expect((await charges("b"))[0]!.status).toBe("pending");
      }
      expect((await w.payments("b")).filter((p) => p.chargeId === chargeId)).toHaveLength(3);
    });

    it("aprobacion demorada: pending (ticket), luego approved; el cron lo aplica sin webhook y una segunda corrida no cambia nada", async () => {
      const pending = w.provider.payPreference(`chg:${chargeId}`, {
        status: "pending",
        createdAt: w.h.clock.now(),
      });
      // El webhook del pago pendiente solo lo registra.
      expect(outcome(await w.webhook(pending.providerPaymentId))).toBe("applied");
      expect((await charges("b"))[0]!.status).toBe("pending");
      // Horas despues Mercado Pago lo aprueba; el webhook NUNCA llega: lo encuentra el cron.
      w.h.clock.advance(5 * HOUR);
      w.provider.approveLater(pending.providerPaymentId, w.h.clock.now());
      const first = await poll();
      expect(first).toMatchObject({ charges: 1, applied: 1, expired: 0, tenantErrors: 0 });
      expect((await charges("b"))[0]!.status).toBe("paid");
      const rows = (await w.payments("b")).filter((p) => p.chargeId === chargeId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "approved" });
      // Idempotente: nada pendiente, nada por aplicar.
      expect(await poll()).toMatchObject({ charges: 0, applied: 0, expired: 0 });
    });

    it("la misma aprobacion demorada por el webhook: pending -> approved aplica una sola vez", async () => {
      const pending = w.provider.payPreference(`chg:${chargeId}`, {
        status: "pending",
        createdAt: w.h.clock.now(),
      });
      await w.webhook(pending.providerPaymentId);
      w.provider.approveLater(pending.providerPaymentId, w.h.clock.now());
      expect(outcome(await w.webhook(pending.providerPaymentId))).toBe("applied");
      expect(outcome(await w.webhook(pending.providerPaymentId))).toBe("duplicate");
      expect((await charges("b"))[0]!.status).toBe("paid");
    });

    it("monto distinto al cobro (la moneda solo puede ser ARS: el cliente real descarta otra): se registra RETENIDO, el cobro sigue pendiente y se avisa; el pago correcto despues si aplica", async () => {
      for (const override of [
        { amount: TEST_SETUP_PRICES.base.list - 1 },
        { amount: TEST_SETUP_PRICES.base.list + 1 },
        { amount: 0 },
      ]) {
        const bad = chargePayment(chargeId, override);
        expect(outcome(await w.deliver(bad)), JSON.stringify(override)).toBe("anomaly");
        expect((await charges("b"))[0]!.status).toBe("pending");
        const row = (await w.payments("b")).find(
          (p) => p.providerPaymentId === bad.providerPaymentId,
        );
        expect(row?.appliedKey).toBe(`mp:payment:${bad.providerPaymentId}:approved:held`);
      }
      expect(await alerts()).toContain("BillingChargeAmountMismatch");
      expect(outcome(await w.deliver(chargePayment(chargeId)))).toBe("applied");
      expect((await charges("b"))[0]!.status).toBe("paid");
    });

    it("pago aprobado sobre un link YA vencido (cobro expired): se registra, alerta de devolucion manual y NO se aplica", async () => {
      w.h.clock.advance(8 * DAY);
      expect(await poll()).toMatchObject({ expired: 1 });
      expect((await charges("b"))[0]!.status).toBe("expired");
      expect([...w.provider.preferences.values()][0]!.expired).toBe(true);
      const late = chargePayment(chargeId);
      expect(outcome(await w.deliver(late))).toBe("anomaly");
      expect((await charges("b"))[0]!.status).toBe("expired");
      expect(await alerts()).toContain("BillingChargeClosed");
      const row = (await w.payments("b")).find(
        (p) => p.providerPaymentId === late.providerPaymentId,
      );
      expect(row).toMatchObject({ chargeId, status: "approved" });
      // Sin la configuracion el alta sigue bloqueada.
      await withoutSubscription("b");
      expect((await checkout("ownerB", { planSlug: "base" })).body.code).toBe("SETUP_REQUIRED");
    });

    it("pago aprobado sobre un cobro cancelado (el link anterior) o ya pagado: se registra y se avisa, sin segundo efecto", async () => {
      const newer = ChargeResponseSchema.parse(
        (await createSetup("b", "base", "call").expect(201)).body,
      ).data!;
      // El primero se cancelo al generar el segundo.
      const stray = chargePayment(chargeId, { amount: TEST_SETUP_PRICES.base.list });
      expect(outcome(await w.deliver(stray))).toBe("anomaly");
      expect((await charges("b")).map((c) => c.status)).toEqual(["canceled", "pending"]);
      // El segundo se paga; un segundo pago del mismo link (doble pago) tampoco aplica.
      expect(outcome(await w.deliver(chargePayment(newer.id)))).toBe("applied");
      expect(outcome(await w.deliver(chargePayment(newer.id)))).toBe("anomaly");
      expect((await charges("b")).map((c) => [c.id, c.status])).toEqual(
        expect.arrayContaining([
          [chargeId, "canceled"],
          [newer.id, "paid"],
        ]),
      );
      expect(await alerts()).toEqual(["BillingChargeClosed"]);
    });

    it("un ticket pagado ANTES del vencimiento y acreditado despues si se aplica (si el cron todavia no cerro el cobro)", async () => {
      const paidAtCounter = w.h.clock.now();
      w.h.clock.advance(8 * DAY);
      const late = chargePayment(chargeId, {
        createdAt: paidAtCounter.toISOString(),
        approvedAt: w.h.clock.now().toISOString(),
      });
      expect(outcome(await w.deliver(late))).toBe("applied");
      expect((await charges("b"))[0]!.status).toBe("paid");
    });

    it("el cron no vence un cobro con un ticket pendiente en Mercado Pago hasta pasada la espera; despues, si", async () => {
      const ticket = w.provider.payPreference(`chg:${chargeId}`, {
        status: "pending",
        createdAt: w.h.clock.now(),
      });
      w.h.clock.advance(8 * DAY);
      expect(await poll()).toMatchObject({ expired: 0 });
      expect((await charges("b"))[0]!.status).toBe("pending");
      // El ticket pendiente vencio en Mercado Pago: sin pagos pendientes, vence tambien el cobro.
      w.provider.setPaymentStatus(ticket.providerPaymentId, "cancelled");
      expect(await poll()).toMatchObject({ expired: 1 });
      expect((await charges("b"))[0]!.status).toBe("expired");
    });

    it("el link de un cobro pendiente VENCIDO no se muestra (checkoutUrl null por el reloj inyectado), aunque el cron no corrio", async () => {
      const visible = ChargeListResponseSchema.parse(
        (await w.get("ownerB", "/api/v1/billing/charges").expect(200)).body,
      ).data!;
      expect(visible.items.find((c) => c.id === chargeId)?.checkoutUrl).toMatch(/^https:/);
      // El reloj inyectado pasa el vencimiento (el cron todavia no cerro el cobro); el token del superadmin se renueva.
      await w.q(`UPDATE "Charge" SET "expiresAt" = $2 WHERE "id" = $1`, [
        chargeId,
        new Date(w.h.clock.now().getTime() - HOUR),
      ]);
      const hidden = ChargeListResponseSchema.parse(
        (await w.get("ownerB", "/api/v1/billing/charges").expect(200)).body,
      ).data!;
      expect(hidden.items.find((c) => c.id === chargeId)).toMatchObject({
        status: "pending",
        checkoutUrl: null,
      });
      const admin = ChargeListResponseSchema.parse(
        (await w.admin("get", `/api/v1/admin/tenants/${w.tenantId.b}/charges`).expect(200)).body,
      ).data!;
      expect(admin.items.find((c) => c.id === chargeId)?.checkoutUrl).toBeNull();
    });

    it("la referencia chg: manda sobre el pago: un pago con preaprobacion, un cobro desconocido o un id raro NO se aplican", async () => {
      const before = await snapshotTenant(w.h.migrator, w.tenantId.b);
      const withSubscription = chargePayment(chargeId, {
        providerSubscriptionId: w.h.seed.b.providerSubscriptionId,
      });
      expect(outcome(await w.deliver(withSubscription))).toBe("anomaly");
      const unknown = chargePayment("11111111-1111-4111-8111-111111111111", { amount: 5_000 });
      expect(outcome(await w.deliver(unknown))).toBe("anomaly");
      const unknownPending = chargePayment("11111111-1111-4111-8111-111111111111", {
        status: "pending",
        amount: 5_000,
      });
      expect(outcome(await w.deliver(unknownPending))).toBe("unmatched");
      const malformed = chargePayment(chargeId, { externalReference: `chg:${chargeId}x` });
      expect(outcome(await w.deliver(malformed))).toBe("unmatched");
      expect((await charges("b"))[0]!.status).toBe("pending");
      expect(await alerts()).toEqual(
        expect.arrayContaining(["BillingChargeUnknown", "BillingReferenceMismatch"]),
      );
      const changed = diffSnapshots(before, await snapshotTenant(w.h.migrator, w.tenantId.b));
      expect(
        changed.filter((t) => !t.startsWith("ErrorLog") && !t.startsWith("OutboxJob")),
      ).toEqual([]);
    });

    it("la conciliacion diaria tambien incluye los pagos chg: (un webhook perdido de un cobro vencido genera la alerta)", async () => {
      w.h.clock.advance(8 * DAY);
      await poll();
      w.provider.setPayment(chargePayment(chargeId));
      const summary = await reconcile();
      expect(summary.tenantErrors).toBe(0);
      expect(await alerts()).toContain("BillingChargeClosed");
      expect((await charges("b"))[0]!.status).toBe("expired");
    });

    it("un pago que nombra el cobro de A solo puede afectar a A (el tenant sale del cobro): B no cambia", async () => {
      const aCharge = (await charges("a"))[0]!;
      const beforeB = await snapshotTenant(w.h.migrator, w.tenantId.b);
      // Pago aprobado (distinto monto) sobre el cobro YA pagado de A: anomalia en A, nunca efectos en B.
      const res = await w.deliver(chargePayment(aCharge.id, { amount: 1_000 }));
      expect(outcome(res)).toBe("anomaly");
      expect(
        diffSnapshots(beforeB, await snapshotTenant(w.h.migrator, w.tenantId.b)).filter(
          (t) => !t.startsWith("ErrorLog"),
        ),
      ).toEqual([]);
      expect((await charges("b"))[0]!.status).toBe("pending");
    });
  });

  describe("cambios de plan y de periodo con la suscripcion al dia", () => {
    it("upgrade B (Base -> Premium): prorrateo con el reloj inyectado; pagado, rige en el acto y el monto de la preaprobacion se actualiza", async () => {
      // La preaprobacion vigente esta autorizada en Mercado Pago: solo asi se intenta el PUT del monto.
      await w.seedProviderSubscription("b", "2026-11-21");
      const res = await checkout("ownerB", { planSlug: "premium" }).expect(201);
      const dto = CheckoutResultResponseSchema.parse(res.body).data!;
      if (dto.kind !== "proration") throw new Error("se esperaba un prorrateo");
      expect(dto.amount).toBe(35_839);
      // Al dia siguiente quedan 9 dias: el monto se calcula con el reloj, no se guarda otro.
      const payment = chargePayment(dto.chargeId);
      expect(outcome(await w.deliver(payment))).toBe("applied");
      expect(await w.subscription("b")).toMatchObject({
        planId: w.h.seed.plans.premium,
        priceSnapshot: 222_200,
        billingCycle: "monthly",
        providerAmountTarget: null,
        providerSubscriptionId: w.h.seed.b.providerSubscriptionId,
        pendingPlanId: null,
        currentPeriodEnd: "2026-11-20",
      });
      expect(await featuresOf("b")).toEqual([...PLAN_FEATURES.premium]);
      expect(w.provider.amountUpdates).toEqual([
        { id: w.h.seed.b.providerSubscriptionId, amount: 222_200 },
      ]);
      const [charge] = await charges("b");
      expect(charge).toMatchObject({ status: "paid" });
      // El pago del cobro no pertenece a la suscripcion (CHECK de exclusividad).
      const row = (await w.payments("b")).find(
        (p) => p.providerPaymentId === payment.providerPaymentId,
      );
      expect(row).toMatchObject({ chargeId: dto.chargeId, subscriptionId: null });
      const panel = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerB", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(panel.plan.slug).toBe("premium");
      expect(panel.pendingCharges).toEqual([]);
    });

    it("el prorrateo cambia con el dia: el ultimo dia del periodo restan 1 de 31 y el monto cae bajo el minimo -> rige sin cobro", async () => {
      // Con el precio de lista de Premium apenas por encima del de Base, el ultimo dia queda < $1.
      await w.setMonthlyPrice("premium", 111_100 + 3_000);
      w.h.clock.set("2026-11-20T12:00:00.000Z");
      const res = await checkout("ownerB", { planSlug: "premium" }).expect(201);
      expect(CheckoutResultResponseSchema.parse(res.body).data).toEqual({ kind: "applied" });
      expect(w.provider.callsTo("createPreference")).toEqual([]);
      expect(await charges("b")).toHaveLength(1); // solo la configuracion sembrada
      expect(await w.subscription("b")).toMatchObject({
        planId: w.h.seed.plans.premium,
        priceSnapshot: 114_100,
        providerAmountTarget: 114_100,
      });
      expect(await featuresOf("b")).toEqual([...PLAN_FEATURES.premium]);
      expect(w.provider.amountUpdates).toEqual([]);
    });

    it("upgrade bajo el minimo cobrable (applied): rige ya y el PUT del monto queda pendiente hasta que Mercado Pago responde (reintento del cron)", async () => {
      // La preaprobacion vigente esta autorizada en Mercado Pago: solo asi se intenta el PUT del monto.
      await w.seedProviderSubscription("b", "2026-11-21");
      await w.setMonthlyPrice("premium", 111_100 + 50);
      const res = await checkout("ownerB", { planSlug: "premium" }).expect(201);
      expect(CheckoutResultResponseSchema.parse(res.body).data).toEqual({ kind: "applied" });
      expect(await w.subscription("b")).toMatchObject({
        planId: w.h.seed.plans.premium,
        priceSnapshot: 111_150,
        providerAmountTarget: 111_150,
      });
      expect(await charges("b")).toHaveLength(1);
      // Caida transitoria: el cron reintenta y limpia la marca.
      w.provider.updateAmountFails = true;
      await poll();
      expect((await w.subscription("b")).providerAmountTarget).toBe(111_150);
      w.provider.updateAmountFails = false;
      await poll();
      expect((await w.subscription("b")).providerAmountTarget).toBeNull();
      expect(w.provider.amountUpdates).toEqual([
        { id: w.h.seed.b.providerSubscriptionId, amount: 111_150 },
      ]);
      // Idempotente.
      await poll();
      expect(w.provider.amountUpdates).toHaveLength(1);
    });

    it("el PUT del monto que falla tras el pago del prorrateo se reintenta (marca providerAmountTarget + cron) sin aplicar dos veces el cambio", async () => {
      // La preaprobacion vigente esta autorizada en Mercado Pago: solo asi se intenta el PUT del monto.
      await w.seedProviderSubscription("b", "2026-11-21");
      const dto = CheckoutResultResponseSchema.parse(
        (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
      ).data!;
      if (dto.kind !== "proration") throw new Error("prorrateo");
      w.provider.updateAmountFails = true;
      expect(outcome(await w.deliver(chargePayment(dto.chargeId)))).toBe("applied");
      expect(await w.subscription("b")).toMatchObject({
        planId: w.h.seed.plans.premium,
        providerAmountTarget: 222_200,
      });
      w.provider.updateAmountFails = false;
      await poll();
      expect(await w.subscription("b")).toMatchObject({ providerAmountTarget: null });
      expect(w.provider.amountUpdates).toEqual([
        { id: w.h.seed.b.providerSubscriptionId, amount: 222_200 },
      ]);
    });

    it("un prorrateo mal calculado NUNCA se aplica gratis: precio del plan nuevo en el ciclo ACTUAL (no el pedido)", async () => {
      // Precio anual de Premium irrelevante para un upgrade mensual: se usa el mensual del plan nuevo.
      await w.q(
        `UPDATE "PlanPrice" SET "amount" = 1000 WHERE "billingCycle" = 'annual' AND "planId" = $1`,
        [w.h.seed.plans.premium],
      );
      const res = await checkout("ownerB", { planSlug: "premium" }).expect(201);
      expect(CheckoutResultResponseSchema.parse(res.body).data).toMatchObject({
        kind: "proration",
        amount: 35_839,
      });
    });

    it("Mercado Pago rechaza la preferencia (monto minimo): 503, no hay Charge y el plan no cambia (nunca applied)", async () => {
      w.provider.preferenceMinimumAmount = 100_000;
      const res = await checkout("ownerB", { planSlug: "premium" });
      expect(res.status).toBe(503);
      expect((await charges("b")).filter((c) => c.kind === "proration")).toEqual([]);
      expect((await w.subscription("b")).planId).toBe(w.h.seed.plans.base);
    });

    it("downgrade A (Premium -> Base): preaprobacion nueva el dia siguiente al fin del periodo (kind scheduled)", async () => {
      const res = await checkout("ownerA", { planSlug: "base" }).expect(201);
      const dto = CheckoutResultResponseSchema.parse(res.body).data!;
      expect(dto).toMatchObject({ kind: "scheduled", effectiveAt: "2026-11-21T03:00:00.000Z" });
      expect(w.provider.created[0]).toMatchObject({
        amount: 111_100,
        frequencyMonths: 1,
        startsAt: new Date("2026-11-21T03:00:00.000Z"),
      });
      expect(await w.subscription("a")).toMatchObject({
        pendingPlanId: w.h.seed.plans.base,
        pendingBillingCycle: "monthly",
        planId: w.h.seed.plans.premium,
      });
      const panel = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(panel).toMatchObject({
        pendingPlanSlug: "base",
        pendingStartsAt: "2026-11-21",
        pendingBillingCycle: "monthly",
      });
    });

    it("cambio de periodo B (mensual -> trimestral): programado, con la frecuencia y el precio del ciclo nuevo; el panel lo informa", async () => {
      const res = await checkout("ownerB", { planSlug: "base", billingCycle: "quarterly" }).expect(
        201,
      );
      expect(CheckoutResultResponseSchema.parse(res.body).data).toMatchObject({
        kind: "scheduled",
        effectiveAt: "2026-11-21T03:00:00.000Z",
      });
      const price = testCyclePrice(111_100, "quarterly");
      expect(w.provider.created[0]).toMatchObject({ amount: price, frequencyMonths: 3 });
      const panel = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerB", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(panel).toMatchObject({
        pendingPlanSlug: "base",
        pendingBillingCycle: "quarterly",
        pendingStartsAt: "2026-11-21",
        billingCycle: "monthly",
      });
      // Primer pago de la preaprobacion trimestral: rige el ciclo nuevo y el periodo cubre 3 meses.
      w.h.clock.set("2026-11-21T04:00:00.000Z");
      w.provider.setSubscription({
        ...w.provider.subscription("fake-preapproval-1")!,
        status: "authorized",
        nextPaymentDay: "2027-02-21",
      });
      const sub = await w.subscription("b");
      expect(
        outcome(
          await w.deliver({
            providerPaymentId: "mp-pay-quarterly-1",
            status: "approved",
            amount: price,
            currency: "ARS",
            externalReference: `sub:${String(sub.id)}`,
            providerSubscriptionId: "fake-preapproval-1",
            createdAt: w.h.clock.now().toISOString(),
            approvedAt: w.h.clock.now().toISOString(),
          }),
        ),
      ).toBe("applied");
      expect(await w.subscription("b")).toMatchObject({
        billingCycle: "quarterly",
        priceSnapshot: price,
        currentPeriodEnd: "2027-02-20",
        pendingBillingCycle: null,
      });
    });

    it("mismo plan y ciclo: 409; subir de plan Y cambiar de periodo a la vez: 422 (un cambio por vez) sin llamar a Mercado Pago", async () => {
      expect((await checkout("ownerB", { planSlug: "base" })).status).toBe(409);
      const both = await checkout("ownerB", { planSlug: "premium", billingCycle: "annual" });
      expect(both.status).toBe(422);
      expect(both.body.code).toBe("VALIDATION_ERROR");
      expect(both.body.errors[0].message).toMatch(/dos pasos/);
      expect(w.provider.calls).toEqual([]);
    });

    it("con un prorrateo o un cambio programado pendiente no se acepta otro cambio (409) y se puede cancelar el pendiente", async () => {
      // Prorrateo pendiente (B).
      const dto = CheckoutResultResponseSchema.parse(
        (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
      ).data!;
      if (dto.kind !== "proration") throw new Error("prorrateo");
      for (const body of [
        { planSlug: "premium" },
        { planSlug: "base", billingCycle: "quarterly" },
      ]) {
        expect((await checkout("ownerB", body)).status, JSON.stringify(body)).toBe(409);
      }
      const panel = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerB", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(panel.pendingCharges).toHaveLength(1);
      expect(panel.pendingCharges![0]).toMatchObject({ id: dto.chargeId, kind: "proration" });
      // Cancelar: el cobro queda canceled y su link se vence en Mercado Pago.
      const res = await cancelPending("ownerB").expect(200);
      expect(res.body.data).toEqual({ canceled: "proration" });
      expect(CancelPendingChangeResponseSchema.parse(res.body).data).toEqual({
        canceled: "proration",
      });
      expect((await charges("b")).find((c) => c.id === dto.chargeId)?.status).toBe("canceled");
      expect(
        [...w.provider.preferences.values()].find(
          (p) => p.input.externalReference === `chg:${dto.chargeId}`,
        )?.expired,
      ).toBe(true);
      // Un pago tardio sobre el link cancelado se registra y alerta, sin aplicar.
      expect(outcome(await w.deliver(chargePayment(dto.chargeId)))).toBe("anomaly");
      expect((await w.subscription("b")).planId).toBe(w.h.seed.plans.base);
      // Y ahora se acepta otro cambio.
      await checkout("ownerB", { planSlug: "base", billingCycle: "quarterly" }).expect(201);
      // Programado pendiente: otro cambio, 409; cancelarlo cancela la preaprobacion.
      expect((await checkout("ownerB", { planSlug: "premium" })).status).toBe(409);
      const cancelScheduled = await cancelPending("ownerB").expect(200);
      expect(cancelScheduled.body.data).toEqual({ canceled: "subscription" });
      expect(CancelPendingChangeResponseSchema.parse(cancelScheduled.body).data).toEqual({
        canceled: "subscription",
      });
      expect(w.provider.callsTo("cancelSubscription")).toEqual([
        { method: "cancelSubscription", id: "fake-preapproval-1" },
      ]);
      expect(await w.subscription("b")).toMatchObject({
        pendingPlanId: null,
        pendingProviderSubscriptionId: null,
        pendingBillingCycle: null,
      });
    });

    it("cancelar el pendiente: solo dueño y admin; sin pendiente es 404", async () => {
      expect((await cancelPending("agentA")).status).toBe(403);
      expect((await cancelPending("ownerA")).status).toBe(404);
      expect((await cancelPending(null)).status).toBe(401);
    });

    it("un prorrateo ya vencido (cron no corrio) no bloquea: el nuevo reemplaza al anterior", async () => {
      await checkout("ownerB", { planSlug: "premium" }).expect(201);
      w.h.clock.advance(3 * DAY);
      const second = CheckoutResultResponseSchema.parse(
        (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
      ).data!;
      expect(second.kind).toBe("proration");
      expect(
        (await charges("b")).filter((c) => c.kind === "proration").map((c) => c.status),
      ).toEqual(["canceled", "pending"]);
    });

    it("pago de un prorrateo cuando el plan ya cambio (cobro desactualizado): registrado y retenido, sin aplicar, con alerta", async () => {
      const dto = CheckoutResultResponseSchema.parse(
        (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
      ).data!;
      if (dto.kind !== "proration") throw new Error("prorrateo");
      // Mientras tanto el tenant paso a otro plan por otra via.
      await w.q(`UPDATE "Subscription" SET "planId" = $2 WHERE "tenantId" = $1`, [
        w.tenantId.b,
        w.h.seed.plans.premium,
      ]);
      expect(outcome(await w.deliver(chargePayment(dto.chargeId)))).toBe("anomaly");
      expect(await alerts()).toContain("BillingChargeStale");
      expect((await charges("b")).find((c) => c.id === dto.chargeId)?.status).toBe("pending");
    });
  });

  describe("regularizar un pago vencido con otro plan y periodo; preaprobacion cancelada por Mercado Pago", () => {
    it("past_due: cualquier plan y ciclo (D24.6), sin exigir la configuracion; pagado, reactiva con el ciclo y el periodo nuevos", async () => {
      await withoutSetup("b");
      await w.setTenantStatus("b", "past_due");
      await w.setPeriodEnd("b", "2026-11-10");
      const res = await checkout("ownerB", { planSlug: "premium", billingCycle: "annual" }).expect(
        201,
      );
      expect(CheckoutResultResponseSchema.parse(res.body).data!.kind).toBe("subscription");
      const price = testCyclePrice(222_200, "annual");
      expect(w.provider.created[0]).toMatchObject({
        amount: price,
        frequencyMonths: 12,
        startsAt: null,
      });
      w.provider.setSubscription({
        ...w.provider.subscription("fake-preapproval-1")!,
        status: "authorized",
        nextPaymentDay: "2027-11-11",
      });
      const sub = await w.subscription("b");
      expect(
        outcome(
          await w.deliver({
            providerPaymentId: "mp-pay-annual-1",
            status: "approved",
            amount: price,
            currency: "ARS",
            externalReference: `sub:${String(sub.id)}`,
            providerSubscriptionId: "fake-preapproval-1",
            createdAt: w.h.clock.now().toISOString(),
            approvedAt: w.h.clock.now().toISOString(),
          }),
        ),
      ).toBe("applied");
      expect(await w.tenantStatus("b")).toBe("active");
      expect(await w.subscription("b")).toMatchObject({
        billingCycle: "annual",
        priceSnapshot: price,
        currentPeriodEnd: "2027-11-10",
        planId: w.h.seed.plans.premium,
      });
    });

    it("un periodo ya vencido aunque el ciclo no la marco (active con fin pasado) tambien regulariza, sin prorrateo gratis", async () => {
      await w.setPeriodEnd("b", "2026-11-05");
      const res = await checkout("ownerB", { planSlug: "premium" }).expect(201);
      expect(CheckoutResultResponseSchema.parse(res.body).data!.kind).toBe("subscription");
      expect(w.provider.callsTo("createPreference")).toEqual([]);
    });

    it("webhook de la preaprobacion cancelada por Mercado Pago: se marca, se avisa y NO cambia Tenant.status; autorizada de nuevo, se desmarca", async () => {
      await w.seedProviderSubscription("a", "2026-12-10", { status: "cancelled" });
      const id = w.h.seed.a.providerSubscriptionId;
      const res = await w.webhook(id, { type: "subscription_preapproval" });
      expect(res.status).toBe(200);
      expect((await w.subscription("a")).providerCancelledAt).not.toBeNull();
      expect(await w.tenantStatus("a")).toBe("active");
      expect(await alerts()).toContain("BillingProviderSubscriptionCancelled");
      await w.seedProviderSubscription("a", "2026-12-10", { status: "authorized" });
      await w.webhook(id, { type: "subscription_preapproval" });
      expect((await w.subscription("a")).providerCancelledAt).toBeNull();
    });

    it("preaprobacion PENDIENTE cancelada (webhook o cron): se descarta el cambio pendiente y el panel vuelve a ofrecer cambiar", async () => {
      await checkout("ownerA", { planSlug: "base" }).expect(201);
      w.provider.setSubscription({
        ...w.provider.subscription("fake-preapproval-1")!,
        status: "cancelled",
      });
      const summary = await poll();
      expect(summary.preapprovalsCleared).toBe(1);
      expect(await w.subscription("a")).toMatchObject({
        pendingPlanId: null,
        pendingProviderSubscriptionId: null,
        pendingBillingCycle: null,
      });
      await checkout("ownerA", { planSlug: "base" }).expect(201);
      w.provider.setSubscription({
        ...w.provider.subscription("fake-preapproval-2")!,
        status: "cancelled",
        externalReference: `sub:${w.h.seed.a.subscriptionId}`,
      });
      await w.webhook("fake-preapproval-2", { type: "subscription_preapproval" }).expect(200);
      expect((await w.subscription("a")).pendingPlanId).toBeNull();
    });

    it("una preaprobacion con la referencia de OTRA suscripcion no se aplica (webhook de B nombrando a A)", async () => {
      await w.seedProviderSubscription("a", "2026-12-10", {
        status: "cancelled",
        providerSubscriptionId: w.h.seed.b.providerSubscriptionId,
      });
      await w.webhook(w.h.seed.b.providerSubscriptionId, { type: "subscription_preapproval" });
      expect((await w.subscription("b")).providerCancelledAt).toBeNull();
      expect((await w.subscription("a")).providerCancelledAt).toBeNull();
    });
  });

  describe("cron billing-pending-poll", () => {
    it("recorre solo los tenants pedidos (SEC-09/SEC-12), una transaccion por tenant, y un tenant que falla no frena a los demas", async () => {
      await withoutSetup("a");
      await withoutSetup("b");
      const a = ChargeResponseSchema.parse(
        (await createSetup("a", "base", "list").expect(201)).body,
      ).data!;
      const b = ChargeResponseSchema.parse(
        (await createSetup("b", "base", "list").expect(201)).body,
      ).data!;
      w.provider.setPayment(chargePayment(a.id));
      w.provider.setPayment(chargePayment(b.id));
      const beforeB = await snapshotTenant(w.h.migrator, w.tenantId.b);
      expect(await poll([w.tenantId.a])).toMatchObject({ tenants: 1, applied: 1 });
      expect(diffSnapshots(beforeB, await snapshotTenant(w.h.migrator, w.tenantId.b))).toEqual([]);
      expect((await charges("a"))[0]!.status).toBe("paid");
      expect((await charges("b"))[0]!.status).toBe("pending");
      // Con Mercado Pago caido cada tenant falla por separado y se reintenta despues.
      w.provider.unavailable = true;
      // A no tiene nada pendiente (no llama a Mercado Pago): solo falla B.
      expect(await poll()).toMatchObject({ tenantErrors: 1 });
      expect(await alerts()).toContain("BillingPendingPollFailed");
      w.provider.unavailable = false;
      expect(await poll()).toMatchObject({ applied: 1, tenantErrors: 0 });
      expect((await charges("b"))[0]!.status).toBe("paid");
    });

    it("los registros del cron no llevan datos personales ni ids de pago (mensajes fijos)", async () => {
      await withoutSetup("b");
      const b = ChargeResponseSchema.parse(
        (await createSetup("b", "base", "list").expect(201)).body,
      ).data!;
      w.provider.unavailable = true;
      await poll();
      const log = JSON.stringify(await w.q(`SELECT * FROM "ErrorLog"`));
      expect(log).not.toContain(b.id);
      expect(log).not.toContain("mercadopago.com");
    });
  });

  describe("panel: planes con precios por periodo y estado de la configuracion", () => {
    it("GET /billing/plans trae un precio por ciclo y el arancel de lista, pero NUNCA el arancel «en llamada»", async () => {
      const res = await w.get("ownerA", "/api/v1/billing/plans").expect(200);
      expect(JSON.stringify(res.body)).not.toContain("setupCallAmount");
      expect(JSON.stringify(res.body)).not.toContain(String(TEST_SETUP_PRICES.premium.call));
      const dto = PlanListResponseSchema.parse(res.body).data!;
      const premium = dto.items.find((p) => p.slug === "premium")!;
      expect(premium.prices?.map((p) => [p.billingCycle, p.amount])).toEqual(
        expect.arrayContaining([
          ["monthly", 222_200],
          ["quarterly", testCyclePrice(222_200, "quarterly")],
          ["semiannual", testCyclePrice(222_200, "semiannual")],
          ["annual", testCyclePrice(222_200, "annual")],
        ]),
      );
      expect(premium).toMatchObject({ setupListAmount: TEST_SETUP_PRICES.premium.list });
      expect(premium).not.toHaveProperty("setupCallAmount");
    });

    it("GET /billing/subscription trae el estado de la configuracion (paid) con su cobro; sin cobro, required; con link, pending", async () => {
      const paid = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerB", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(paid.setup).toMatchObject({
        status: "paid",
        charge: { kind: "setup", status: "paid" },
      });
      await withoutSetup("b");
      const required = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerB", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(required.setup).toEqual({ status: "required" });
      await createSetup("b", "base", "list").expect(201);
      const pending = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerB", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(pending.setup?.status).toBe("pending");
      expect(pending.setup?.charge?.checkoutUrl).toMatch(/^https:/);
    });

    it("GET /billing/charges: solo los cobros del tenant, sin ids del proveedor; el agente no (D10)", async () => {
      const res = await w.get("ownerA", "/api/v1/billing/charges").expect(200);
      const dto = ChargeListResponseSchema.parse(res.body).data!;
      expect(dto.items).toHaveLength(1);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(w.h.seed.a.chargePreferenceId);
      expect(text).not.toContain(w.h.seed.b.chargeId);
      expect(text).not.toContain(w.tenantId.a);
      expect((await w.get("agentA", "/api/v1/billing/charges")).status).toBe(403);
    });
  });
});
