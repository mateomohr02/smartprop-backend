import {
  CheckoutResultResponseSchema,
  paymentApplyIdempotencyKey,
  type ProviderPayment,
  type ProviderSubscription,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createErrorLogService } from "../../src/shared/errorlog/index.js";
import { runBillingPendingPoll } from "../../src/worker/jobs/billing-pending-poll.js";
import { reconcilePayments } from "../../src/worker/jobs/reconcile-payments.js";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";

/**
 * D43 · revision adversarial final de cobros. Postgres real con RLS, Mercado Pago FALSO y el reloj inyectado (2026-11-11 12:00 UTC;
 * A en Premium y B en Base, periodo pagado hasta 2026-11-20, tenants en Cordoba).
 *  H1 prorrateo pagado tras renovarse el periodo; H2 pago aprobado que no se ubica; H3 doble cobro al programar un cambio;
 *  M4 mediacion; M5 vencer el link y conciliar cobros cerrados; M6 monto del pago junto al estado; M9 nonce de idempotencia.
 */
describe("D43 · correcciones de la revision adversarial (Postgres real)", () => {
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
  const reconcile = () =>
    reconcilePayments(
      { sequelize: w.h.sequelize, provider: w.provider, errorLog: errorLog() },
      w.h.clock,
    );
  const checkout = (user: Parameters<BillingWorld["post"]>[0], body: object) =>
    w.post(user, "/api/v1/billing/checkout", body);
  const cancelPending = (user: Parameters<BillingWorld["post"]>[0]) =>
    request(w.app).delete("/api/v1/billing/pending-change").set(w.w.as(user));
  const outcome = (res: { body: { data?: { outcome?: string } } }): string | undefined =>
    res.body.data?.outcome;
  const alerts = async () => (await w.billingAlerts()).map((a) => a.errorType);
  const charges = (tenant: "a" | "b") =>
    w.q<{
      id: string;
      kind: string;
      status: string;
      expiresAt: Date | null;
      referencePeriodEnd: string | null;
    }>(
      `SELECT "id","kind","status","expiresAt","referencePeriodEnd"::text AS "referencePeriodEnd"
         FROM "Charge" WHERE "tenantId" = $1 ORDER BY "createdAt", "id"`,
      [w.tenantId[tenant]],
    );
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
  const upgradeB = async () => {
    const dto = CheckoutResultResponseSchema.parse(
      (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
    ).data!;
    if (dto.kind !== "proration") throw new Error("prorrateo");
    return dto;
  };

  describe("H1 · un prorrateo pagado despues de renovarse el periodo no se aplica", () => {
    it("el link vence al terminar el periodo vigente (si es antes de las 48 h) y guarda el periodo de referencia", async () => {
      await w.setPeriodEnd("b", "2026-11-11"); // hoy es el ultimo dia
      const dto = await upgradeB();
      const [charge] = await charges("b");
      // Fin del dia 2026-11-11 en Cordoba (UTC-3) = 2026-11-12T03:00Z: 15 h despues de las 12:00 UTC, no 48.
      expect(charge!.expiresAt!.toISOString()).toBe("2026-11-12T03:00:00.000Z");
      expect(dto.chargeId).toBe(charge!.id);
      expect(charge!.referencePeriodEnd).toBe("2026-11-11");
      const preference = [...w.provider.preferences.values()][0]!.input;
      expect(preference.expiresAt.toISOString()).toBe("2026-11-12T03:00:00.000Z");
    });

    it("con el periodo lejos de terminar, el link sigue durando 48 h", async () => {
      await upgradeB();
      const [charge] = await charges("b");
      expect(charge!.expiresAt!.toISOString()).toBe("2026-11-13T12:00:00.000Z");
      expect(charge!.referencePeriodEnd).toBe("2026-11-20");
    });

    it("pedir el upgrade el ultimo dia, renovar el periodo y pagar el link: no se aplica, queda retenido y alerta", async () => {
      await w.setPeriodEnd("b", "2026-11-11");
      await w.seedProviderSubscription("b", "2026-12-12");
      const dto = await upgradeB();
      // Se renueva el periodo (cobro mensual aprobado de la suscripcion) mientras el link sigue abierto.
      const renewal = await w.paymentFor("b");
      expect(outcome(await w.deliver(renewal))).toBe("applied");
      const renewed = (await w.subscription("b")).currentPeriodEnd as string;
      expect(renewed > "2026-11-11").toBe(true);

      const late = chargePayment(dto.chargeId);
      const res = await w.deliver(late);
      expect([res.status, outcome(res)]).toEqual([200, "anomaly"]);
      expect(await alerts()).toContain("BillingChargeStale");
      // Sin efectos: plan, precio y periodo no cambian y el cobro sigue pendiente (se devuelve a mano).
      const sub = await w.subscription("b");
      expect(sub).toMatchObject({
        planId: w.h.seed.plans.base,
        priceSnapshot: 111_100,
        currentPeriodEnd: renewed,
      });
      expect((await charges("b"))[0]).toMatchObject({ status: "pending" });
      expect(
        (await w.payments("b")).find((p) => p.providerPaymentId === late.providerPaymentId),
      ).toMatchObject({ status: "approved", appliedKey: expect.stringContaining(":held") });
    });

    it("sin renovacion el mismo pago SI se aplica (el control del caso anterior)", async () => {
      await w.setPeriodEnd("b", "2026-11-11");
      await w.seedProviderSubscription("b", "2026-12-12");
      const dto = await upgradeB();
      expect(outcome(await w.deliver(chargePayment(dto.chargeId)))).toBe("applied");
      expect((await w.subscription("b")).planId).toBe(w.h.seed.plans.premium);
    });
  });

  describe("H2 · un pago aprobado que no se ubica deja una alerta", () => {
    const orphan = (overrides: Partial<ProviderPayment> = {}): ProviderPayment => ({
      providerPaymentId: "mp-pay-huerfano-7788",
      status: "approved",
      amount: 111_100,
      currency: "ARS",
      externalReference: null,
      providerSubscriptionId: null,
      createdAt: w.h.clock.now().toISOString(),
      approvedAt: w.h.clock.now().toISOString(),
      ...overrides,
    });

    it("sin referencia externa ni preaprobacion: unmatched con BillingPaymentUnmatched (texto fijo, solo el sufijo del id)", async () => {
      const res = await w.deliver(orphan());
      expect([res.status, outcome(res)]).toEqual([200, "unmatched"]);
      expect(await alerts()).toContain("BillingPaymentUnmatched");
      const text = JSON.stringify(await w.q(`SELECT "errorType","message" FROM "ErrorLog"`));
      expect(text).toContain("7788");
      expect(text).not.toContain("mp-pay-huerfano-7788");
      expect(text).not.toContain("111100");
    });

    it("una preaprobacion que ninguna suscripcion conoce (reemplazada o cancelada que Mercado Pago ya cobro): alerta", async () => {
      const res = await w.deliver(
        orphan({
          providerPaymentId: "mp-pay-vieja-4455",
          providerSubscriptionId: "mp-preapproval-reemplazada",
          externalReference: `sub:${w.h.seed.a.subscriptionId}`,
        }),
      );
      expect(outcome(res)).toBe("unmatched");
      expect(await alerts()).toContain("BillingPaymentUnmatched");
    });

    it("una preaprobacion reemplazada ENTRE la busqueda y la aplicacion (cobro en vuelo): alerta con el tenant", async () => {
      await w.seedProviderSubscription("a", "2026-12-20");
      const payment = await w.paymentFor("a");
      w.provider.setPayment(payment);
      const locker = await w.h.pg.connect("migrator");
      try {
        await locker.query("BEGIN");
        await locker.query(`SELECT "id" FROM "Subscription" WHERE "tenantId" = $1 FOR UPDATE`, [
          w.tenantId.a,
        ]);
        const hook = new Promise<request.Response>((resolve, reject) => {
          w.webhook(payment.providerPaymentId).end((e, r) => (e ? reject(e) : resolve(r)));
        });
        for (let i = 0; i < 500 && (await w.blockedBackends()) < 1; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(await w.blockedBackends()).toBe(1);
        // Mientras el webhook espera, la preaprobacion vigente se reemplaza por otra.
        await locker.query(
          `UPDATE "Subscription" SET "providerSubscriptionId" = 'mp-sub-reemplazada' WHERE "tenantId" = $1`,
          [w.tenantId.a],
        );
        await locker.query("COMMIT");
        const res = await hook;
        expect([res.status, outcome(res)]).toEqual([200, "unmatched"]);
      } finally {
        await locker.query("ROLLBACK").catch(() => undefined);
        await locker.end();
      }
      const found = (await w.billingAlerts()).filter(
        (a) => a.errorType === "BillingPaymentUnmatched",
      );
      expect(found).toEqual([{ errorType: "BillingPaymentUnmatched", tenantId: w.tenantId.a }]);
    });

    it("un pago NO aprobado que no se ubica no alerta", async () => {
      for (const status of ["pending", "rejected"] as const) {
        const res = await w.deliver(orphan({ status, providerPaymentId: `mp-pay-${status}-1` }));
        expect(outcome(res)).toBe("unmatched");
      }
      expect(await alerts()).not.toContain("BillingPaymentUnmatched");
    });

    it("la conciliacion lo cuenta: un pago aprobado de la referencia de la suscripcion con una preaprobacion desconocida suma una alerta", async () => {
      w.provider.setPayment(
        orphan({
          providerPaymentId: "mp-pay-conciliacion-9911",
          providerSubscriptionId: "mp-preapproval-vieja",
          externalReference: `sub:${w.h.seed.b.subscriptionId}`,
        }),
      );
      const summary = await reconcile();
      expect(summary.unmatched).toBeGreaterThanOrEqual(1);
      expect(summary.alerts).toBeGreaterThanOrEqual(1);
      expect(await alerts()).toContain("BillingPaymentUnmatched");
    });
  });

  describe("H3 · al programar un cambio, la preaprobacion vieja se cancela cuando la nueva queda autorizada", () => {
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
    const authorize = (ids: { pending: string; subscriptionId: string }) => {
      const created = w.provider.subscription(ids.pending)!;
      w.provider.setSubscription({
        ...created,
        status: "authorized",
        externalReference: `sub:${ids.subscriptionId}`,
      } satisfies ProviderSubscription);
    };
    const preapprovalHook = (id: string) =>
      w.webhook(id, {
        body: { type: "subscription_preapproval", action: "updated", data: { id } },
      });

    it("mientras la nueva esta pendiente la vigente NO se toca; al autorizarse se cancela, una sola vez", async () => {
      const ids = await schedule();
      expect(w.provider.callsTo("cancelSubscription")).toEqual([]);
      await preapprovalHook(ids.pending).expect(200); // todavia `pending` en Mercado Pago
      expect(w.provider.callsTo("cancelSubscription")).toEqual([]);

      authorize(ids);
      await preapprovalHook(ids.pending).expect(200);
      expect(w.provider.callsTo("cancelSubscription")).toEqual([
        { method: "cancelSubscription", id: ids.current },
      ]);
      expect(w.provider.subscription(ids.current)?.status).toBe("cancelled");
      // El periodo ya pagado sigue (es por tiempo) y el cambio sigue pendiente hasta su primer cobro.
      expect(await w.subscription("a")).toMatchObject({
        currentPeriodEnd: "2026-11-20",
        pendingProviderSubscriptionId: ids.pending,
      });
      // Idempotente: otra notificacion o el cron no la cancelan de nuevo.
      await preapprovalHook(ids.pending).expect(200);
      await poll();
      expect(w.provider.callsTo("cancelSubscription")).toHaveLength(1);
    });

    it("si cancelar falla se avisa y el cron lo reintenta hasta lograrlo", async () => {
      const ids = await schedule();
      authorize(ids);
      w.provider.cancelFails = true;
      await preapprovalHook(ids.pending).expect(200);
      expect(await alerts()).toContain("BillingSupersededCancelFailed");
      expect(w.provider.subscription(ids.current)?.status).toBe("authorized");
      await poll(); // sigue fallando: no pasa nada grave
      expect(w.provider.subscription(ids.current)?.status).toBe("authorized");
      w.provider.cancelFails = false;
      await poll();
      expect(w.provider.subscription(ids.current)?.status).toBe("cancelled");
    });

    it("sin el webhook, el cron lo cancela cuando la nueva esta autorizada", async () => {
      const ids = await schedule();
      authorize(ids);
      await poll();
      expect(w.provider.subscription(ids.current)?.status).toBe("cancelled");
    });

    it("un alta (sin preaprobacion vigente) no cancela nada al autorizarse la pendiente", async () => {
      await w.q(`DELETE FROM "Payment" WHERE "tenantId" = $1`, [w.tenantId.b]);
      await w.q(`DELETE FROM "Subscription" WHERE "tenantId" = $1`, [w.tenantId.b]);
      await checkout("ownerB", { planSlug: "base" }).expect(201);
      const sub = await w.subscription("b");
      const pending = sub.pendingProviderSubscriptionId as string;
      w.provider.setSubscription({
        ...w.provider.subscription(pending)!,
        status: "authorized",
        externalReference: `sub:${sub.id as string}`,
      });
      await preapprovalHook(pending).expect(200);
      await poll();
      expect(w.provider.callsTo("cancelSubscription")).toEqual([]);
    });
  });

  describe("M4 · un pago aprobado nunca retrocede a pending (mediacion)", () => {
    it("suscripcion: el pago aprobado que pasa a pending queda aprobado, no cambia el periodo y avisa BillingPaymentInMediation", async () => {
      await w.seedProviderSubscription("a", "2026-12-20");
      const payment = await w.paymentFor("a");
      expect(outcome(await w.deliver(payment))).toBe("applied");
      const period = (await w.subscription("a")).currentPeriodEnd;
      w.provider.setPayment({ ...payment, status: "pending" });
      expect(outcome(await w.webhook(payment.providerPaymentId))).toBe("anomaly");
      expect(await alerts()).toContain("BillingPaymentInMediation");
      expect(
        (await w.payments("a")).find((p) => p.providerPaymentId === payment.providerPaymentId),
      ).toMatchObject({
        status: "approved",
        appliedKey: paymentApplyIdempotencyKey(payment.providerPaymentId, "approved"),
      });
      expect((await w.subscription("a")).currentPeriodEnd).toBe(period);
      // Vuelve a aprobarse: sigue siendo el mismo pago ya aplicado (duplicado), sin reevaluar nada.
      w.provider.setPayment(payment);
      expect(outcome(await w.webhook(payment.providerPaymentId))).toBe("duplicate");
    });

    it("cobro: el pago que cerro el cobro y pasa a pending no lo reabre ni se retiene como charge_closed al aprobarse otra vez", async () => {
      await w.seedProviderSubscription("b", "2026-11-21");
      const dto = await upgradeB();
      const payment = chargePayment(dto.chargeId);
      expect(outcome(await w.deliver(payment))).toBe("applied");
      w.provider.setPayment({ ...payment, status: "pending" });
      expect(outcome(await w.webhook(payment.providerPaymentId))).toBe("anomaly");
      expect(await alerts()).toContain("BillingPaymentInMediation");
      expect((await charges("b"))[0]).toMatchObject({ status: "paid" });
      w.provider.setPayment(payment);
      expect(outcome(await w.webhook(payment.providerPaymentId))).toBe("duplicate");
      expect(await alerts()).not.toContain("BillingChargeClosed");
    });

    it("una fila que ya habia retrocedido (antes de esta regla) y se vuelve a aprobar NO se retiene como charge_closed: ese pago cerro el cobro", async () => {
      await w.seedProviderSubscription("b", "2026-11-21");
      const dto = await upgradeB();
      const payment = chargePayment(dto.chargeId);
      expect(outcome(await w.deliver(payment))).toBe("applied");
      // Estado heredado: la fila quedo `pending` con la clave de ese estado.
      await w.q(
        `UPDATE "Payment" SET "status" = 'pending', "appliedKey" = $2 WHERE "providerPaymentId" = $1`,
        [payment.providerPaymentId, `${payment.providerPaymentId}:pending`],
      );
      expect(outcome(await w.webhook(payment.providerPaymentId))).toBe("duplicate");
      expect(await alerts()).not.toContain("BillingChargeClosed");
      expect((await charges("b"))[0]).toMatchObject({ status: "paid" });
    });
  });

  describe("M5 · cobros pagados: vencer el link y conciliar segundos pagos", () => {
    it("al pagarse el cobro, su preferencia se vence en Mercado Pago", async () => {
      await w.seedProviderSubscription("b", "2026-11-21");
      const dto = await upgradeB();
      expect([...w.provider.preferences.values()][0]!.expired).toBe(false);
      expect(outcome(await w.deliver(chargePayment(dto.chargeId)))).toBe("applied");
      expect([...w.provider.preferences.values()][0]!.expired).toBe(true);
    });

    it("si no se pudo vencer, el pago igual se aplica (mejor esfuerzo)", async () => {
      await w.seedProviderSubscription("b", "2026-11-21");
      const dto = await upgradeB();
      w.provider.expireFails = true;
      expect(outcome(await w.deliver(chargePayment(dto.chargeId)))).toBe("applied");
      expect((await charges("b"))[0]).toMatchObject({ status: "paid" });
    });

    it("la conciliacion encuentra un SEGUNDO pago aprobado sobre un cobro ya pagado (sin webhook): queda retenido y alertado", async () => {
      await w.seedProviderSubscription("b", "2026-11-21");
      const dto = await upgradeB();
      expect(outcome(await w.deliver(chargePayment(dto.chargeId)))).toBe("applied");
      const second = chargePayment(dto.chargeId, { providerPaymentId: "mp-pay-segundo-0042" });
      w.provider.setPayment(second);
      const summary = await reconcile();
      expect(summary.alerts).toBeGreaterThanOrEqual(1);
      expect(await alerts()).toContain("BillingChargeClosed");
      expect(
        (await w.payments("b")).find((p) => p.providerPaymentId === "mp-pay-segundo-0042"),
      ).toMatchObject({ status: "approved", appliedKey: expect.stringContaining(":held") });
      expect(
        (await charges("b")).filter((c) => c.kind === "proration" && c.status === "paid"),
      ).toHaveLength(1);
      // Una segunda pasada no vuelve a registrar nada.
      const again = await reconcile();
      expect(again.repaired).toBe(0);
    });

    it("tambien en una configuracion bonificada: un pago aprobado sobre ella queda retenido", async () => {
      await w.q(`DELETE FROM "Charge" WHERE "tenantId" = $1`, [w.tenantId.b]);
      const waived = await w.admin(
        "post",
        `/api/v1/admin/tenants/${w.tenantId.b}/setup-charge/waive`,
        {
          reason: "Piloto de prueba",
        },
      );
      expect(waived.status).toBe(200);
      const chargeId = (await charges("b"))[0]!.id;
      w.provider.setPayment({
        providerPaymentId: "mp-pay-sobre-bonificada",
        status: "approved",
        amount: 5_000,
        currency: "ARS",
        externalReference: `chg:${chargeId}`,
        providerSubscriptionId: null,
        createdAt: w.h.clock.now().toISOString(),
        approvedAt: w.h.clock.now().toISOString(),
      });
      const summary = await reconcile();
      expect(summary.alerts).toBeGreaterThanOrEqual(1);
      expect(await alerts()).toEqual(
        expect.arrayContaining([expect.stringMatching(/^BillingCharge(Closed|AmountMismatch)$/)]),
      );
    });
  });

  describe("M6 · el monto y la moneda del pago acompanan al estado", () => {
    it("un pago registrado pending con otro monto que despues se aprueba por el monto del cobro lo paga (sin quedar trabado por el guard)", async () => {
      await w.seedProviderSubscription("b", "2026-11-21");
      const dto = await upgradeB();
      const registered = chargePayment(dto.chargeId, {
        providerPaymentId: "mp-pay-monto-cambia",
        status: "pending",
        amount: dto.amount + 777,
        approvedAt: null,
      });
      expect(outcome(await w.deliver(registered))).toBe("applied");
      expect(
        (await w.payments("b")).find((p) => p.providerPaymentId === "mp-pay-monto-cambia"),
      ).toMatchObject({ status: "pending", amount: dto.amount + 777 });
      // Mercado Pago ajusta el monto y lo aprueba: la fila toma el monto nuevo y el cobro se paga.
      w.provider.setPayment({ ...registered, status: "approved", amount: dto.amount });
      const res = await w.webhook("mp-pay-monto-cambia");
      expect([res.status, outcome(res)]).toEqual([200, "applied"]);
      expect(
        (await w.payments("b")).find((p) => p.providerPaymentId === "mp-pay-monto-cambia"),
      ).toMatchObject({ status: "approved", amount: dto.amount, currency: "ARS" });
      expect((await charges("b"))[0]).toMatchObject({ status: "paid" });
    });
  });

  describe("M9 · la clave de idempotencia del checkout lleva un nonce de la fila", () => {
    it("tras cancelar el cambio pendiente, pedir lo mismo en la misma hora crea una preaprobacion NUEVA (otra clave)", async () => {
      await checkout("ownerA", { planSlug: "base" }).expect(201);
      await cancelPending("ownerA").expect(200);
      await checkout("ownerA", { planSlug: "base" }).expect(201);
      const [first, second] = w.provider.created;
      expect(first!.idempotencyKey).not.toBe(second!.idempotencyKey);
      expect(
        second!.idempotencyKey.startsWith(first!.idempotencyKey.split(":").slice(0, 5).join(":")),
      ).toBe(true);
      expect(w.provider.callsTo("createSubscription")).toHaveLength(2);
      expect(HOUR).toBeGreaterThan(0);
    });
  });
});
