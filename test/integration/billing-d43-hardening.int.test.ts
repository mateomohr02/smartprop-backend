import {
  CheckoutResultResponseSchema,
  ChargeResponseSchema,
  type ProviderPayment,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createErrorLogService } from "../../src/shared/errorlog/index.js";
import { runBillingPendingPoll } from "../../src/worker/jobs/billing-pending-poll.js";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";

/**
 * D43 · endurecimiento tras la revision de seguridad: sincronizacion del monto de la preaprobacion (ventana del monto previo,
 * preaprobacion cancelada o rechazada, alerta de marca vencida), reembolsos y contracargos, regularizacion con un prorrateo vivo,
 * altas simultaneas, vencimiento del link si falla el guardado y concurrencia real contra Postgres (webhook vs webhook, webhook vs
 * cancelar el cambio pendiente, webhook vs regenerar la configuracion, dos checkouts del mismo tenant). El reloj es el inyectado
 * (2026-11-11 12:00 UTC; B en Base con el periodo pagado hasta 2026-11-20).
 */
describe("D43 · endurecimiento del cobro (Postgres real)", () => {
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
  const checkout = (user: Parameters<BillingWorld["post"]>[0], body: object) =>
    w.post(user, "/api/v1/billing/checkout", body);
  const cancelPending = (user: Parameters<BillingWorld["post"]>[0]) =>
    request(w.app).delete("/api/v1/billing/pending-change").set(w.w.as(user));
  const outcome = (res: { body: { data?: { outcome?: string } } }): string | undefined =>
    res.body.data?.outcome;
  const alerts = async () => (await w.billingAlerts()).map((a) => a.errorType);
  const charges = (tenant: "a" | "b") =>
    w.q<{ id: string; kind: string; status: string }>(
      `SELECT * FROM "Charge" WHERE "tenantId" = $1 ORDER BY "createdAt", "id"`,
      [w.tenantId[tenant]],
    );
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
  /** Upgrade de B por debajo del minimo cobrable: rige ya y deja la marca del monto (previo 111100, objetivo 111150). */
  const upgradeWithMark = async (): Promise<void> => {
    await w.seedProviderSubscription("b", "2026-11-21");
    await w.setMonthlyPrice("premium", 111_100 + 50);
    const res = await checkout("ownerB", { planSlug: "premium" }).expect(201);
    expect(CheckoutResultResponseSchema.parse(res.body).data).toEqual({ kind: "applied" });
  };
  const mark = async () =>
    (await w.subscription("b")) as {
      providerAmountTarget: number | null;
      providerAmountPrevious: number | null;
      providerAmountTargetSince: Date | null;
      priceSnapshot: number;
      currentPeriodEnd: string;
    };

  describe("1 · sincronizacion del monto de la preaprobacion", () => {
    it("el upgrade deja la marca con el monto previo y la fecha; al sincronizar se limpia todo", async () => {
      await upgradeWithMark();
      expect(await mark()).toMatchObject({
        priceSnapshot: 111_150,
        providerAmountTarget: 111_150,
        providerAmountPrevious: 111_100,
        providerAmountTargetSince: w.h.clock.now(),
      });
      await poll();
      expect(await mark()).toMatchObject({
        providerAmountTarget: null,
        providerAmountPrevious: null,
        providerAmountTargetSince: null,
      });
    });

    it("un rechazo PERMANENTE del PUT: alerta cada intento, la marca sigue, y a las 24 h se avisa que esta vencida", async () => {
      await upgradeWithMark();
      w.provider.updateAmountRejects = true;
      await poll();
      expect(await alerts()).toContain("BillingProviderAmountSyncRejected");
      expect(await alerts()).not.toContain("BillingProviderAmountSyncStale");
      expect((await mark()).providerAmountTarget).toBe(111_150);

      w.h.clock.advance(23 * HOUR);
      await poll();
      expect(await alerts()).not.toContain("BillingProviderAmountSyncStale");
      w.h.clock.advance(2 * HOUR);
      await poll();
      expect(await alerts()).toContain("BillingProviderAmountSyncStale");
      expect((await mark()).providerAmountTarget).toBe(111_150);
      // Los textos son fijos: ni montos ni ids.
      const text = JSON.stringify(await w.q(`SELECT "errorType","message" FROM "ErrorLog"`));
      expect(text).not.toContain("111150");
      expect(text).not.toContain(w.h.seed.b.providerSubscriptionId);
    });

    it("con la marca activa, Mercado Pago cobra el monto VIEJO: el pago se aplica y extiende el periodo; un tercer monto sigue siendo anomalia", async () => {
      await upgradeWithMark();
      w.provider.updateAmountRejects = true;
      await poll();
      const before = await mark();
      expect(before.currentPeriodEnd).toBe("2026-11-20");

      await w.seedProviderSubscription("b", "2026-12-21");
      const old = await w.paymentFor("b", { amount: 111_100 });
      const res = await w.deliver(old);
      expect([res.status, outcome(res)]).toEqual([200, "applied"]);
      expect(await w.tenantStatus("b")).toBe("active");
      expect((await mark()).currentPeriodEnd).toBe("2026-12-10");
      expect((await mark()).priceSnapshot).toBe(111_150); // el precio que rige no cambia
      expect(await alerts()).not.toContain("BillingAmountMismatch");

      // El monto NUEVO tambien vale; un tercero, no.
      const fresh = await w.paymentFor("b", { amount: 111_150 });
      expect(outcome(await w.deliver(fresh))).toBe("applied");
      const other = await w.paymentFor("b", { amount: 5 });
      expect(outcome(await w.deliver(other))).toBe("anomaly");
      expect(await alerts()).toContain("BillingAmountMismatch");
    });

    it("sincronizada la marca, el monto previo YA NO vale (sin marca no hay ventana)", async () => {
      await upgradeWithMark();
      await poll();
      expect((await mark()).providerAmountTarget).toBeNull();
      await w.seedProviderSubscription("b", "2026-12-21");
      const old = await w.paymentFor("b", { amount: 111_100 });
      expect(outcome(await w.deliver(old))).toBe("anomaly");
      expect(await alerts()).toContain("BillingAmountMismatch");
    });

    it("el pago del prorrateo con el PUT caido deja la marca con el monto previo (el vigente antes del cambio)", async () => {
      await w.seedProviderSubscription("b", "2026-11-21");
      const dto = CheckoutResultResponseSchema.parse(
        (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
      ).data!;
      if (dto.kind !== "proration") throw new Error("prorrateo");
      w.provider.updateAmountRejects = true;
      expect(outcome(await w.deliver(chargePayment(dto.chargeId)))).toBe("applied");
      expect(await mark()).toMatchObject({
        providerAmountTarget: 222_200,
        providerAmountPrevious: 111_100,
      });
      // El cobro viejo (111100) y el nuevo (222200) de la preaprobacion se aceptan mientras dure la marca.
      await w.seedProviderSubscription("b", "2026-12-21");
      expect(outcome(await w.deliver(await w.paymentFor("b", { amount: 111_100 })))).toBe(
        "applied",
      );
    });

    it("con la preaprobacion marcada cancelada o no autorizada en Mercado Pago NO se intenta el PUT; autorizada, si", async () => {
      await upgradeWithMark();
      const providerId = w.h.seed.b.providerSubscriptionId;
      // Marcada cancelada (webhook de preaprobaciones): ni siquiera se consulta.
      await w.q(`UPDATE "Subscription" SET "providerCancelledAt" = now() WHERE "tenantId" = $1`, [
        w.tenantId.b,
      ]);
      await poll();
      expect(w.provider.callsTo("updateSubscriptionAmount")).toEqual([]);
      expect((await mark()).providerAmountTarget).toBe(111_150);
      // Desmarcada, pero Mercado Pago la informa pausada, cancelada o desconocida: tampoco.
      await w.q(`UPDATE "Subscription" SET "providerCancelledAt" = NULL WHERE "tenantId" = $1`, [
        w.tenantId.b,
      ]);
      for (const status of ["paused", "cancelled", "pending"] as const) {
        await w.seedProviderSubscription("b", null, { status });
        await poll();
        expect(w.provider.callsTo("updateSubscriptionAmount"), status).toEqual([]);
      }
      w.provider.reset();
      await poll(); // el proveedor no conoce la preaprobacion (null)
      expect(w.provider.callsTo("updateSubscriptionAmount")).toEqual([]);
      // La marca vencida se avisa aunque no se pueda intentar.
      w.h.clock.advance(25 * HOUR);
      await poll();
      expect(await alerts()).toContain("BillingProviderAmountSyncStale");
      // Autorizada: se sincroniza.
      await w.seedProviderSubscription("b", "2026-12-21", { status: "authorized" });
      await poll();
      expect(w.provider.amountUpdates).toEqual([{ id: providerId, amount: 111_150 }]);
      expect((await mark()).providerAmountTarget).toBeNull();
    });
  });

  describe("7 · reembolsos y contracargos", () => {
    it("un pago aprobado y aplicado que luego se reembolsa: se registra, no cambia el periodo y avisa al equipo (texto fijo)", async () => {
      await w.seedProviderSubscription("a", "2026-12-20");
      const payment = await w.paymentFor("a");
      expect(outcome(await w.deliver(payment))).toBe("applied");
      const applied = (await w.subscription("a")).currentPeriodEnd;

      w.provider.setPayment({ ...payment, status: "refunded" });
      expect(outcome(await w.webhook(payment.providerPaymentId))).toBe("applied");
      expect(await alerts()).toContain("BillingPaymentReversed");
      expect((await w.subscription("a")).currentPeriodEnd).toBe(applied);
      expect(
        (await w.payments("a")).find((p) => p.providerPaymentId === payment.providerPaymentId),
      ).toMatchObject({ status: "refunded" });
      // Reentregado: duplicado, sin otra aplicacion.
      expect(outcome(await w.webhook(payment.providerPaymentId))).toBe("duplicate");
    });

    it("un pago ya reembolsado o contracargado la PRIMERA vez que se ve no se aplica y avisa", async () => {
      await w.seedProviderSubscription("a", "2026-12-20");
      const before = (await w.subscription("a")).currentPeriodEnd;
      for (const status of ["refunded", "charged_back"] as const) {
        const payment = await w.paymentFor("a", { status });
        expect(outcome(await w.deliver(payment)), status).toBe("applied");
      }
      expect(await alerts()).toContain("BillingPaymentReversed");
      expect((await w.subscription("a")).currentPeriodEnd).toBe(before);
    });

    it("un cobro (prorrateo) ya pagado cuyo pago se contracarga: el cobro y el plan quedan, se avisa al equipo", async () => {
      await w.seedProviderSubscription("b", "2026-11-21");
      const dto = CheckoutResultResponseSchema.parse(
        (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
      ).data!;
      if (dto.kind !== "proration") throw new Error("prorrateo");
      const payment = chargePayment(dto.chargeId);
      expect(outcome(await w.deliver(payment))).toBe("applied");
      w.provider.setPayment({ ...payment, status: "charged_back" });
      expect(outcome(await w.webhook(payment.providerPaymentId))).toBe("applied");
      expect(await alerts()).toContain("BillingPaymentReversed");
      expect((await charges("b"))[0]).toMatchObject({ status: "paid" });
      expect((await w.subscription("b")).planId).toBe(w.h.seed.plans.premium);
    });
  });

  describe("5 · regularizar con un prorrateo vivo", () => {
    it("con un prorrateo pendiente vivo, regularizar es 409 (un cambio por vez); cancelado el prorrateo, se puede", async () => {
      const proration = CheckoutResultResponseSchema.parse(
        (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
      ).data!;
      expect(proration.kind).toBe("proration");
      await w.setTenantStatus("b", "past_due");
      const refused = await checkout("ownerB", { planSlug: "base" });
      expect([refused.status, refused.body.code]).toEqual([409, "CONFLICT"]);
      expect(w.provider.callsTo("createSubscription")).toEqual([]);
      expect((await charges("b")).filter((c) => c.status === "pending")).toHaveLength(1);

      await cancelPending("ownerB").expect(200);
      const created = await checkout("ownerB", { planSlug: "base" }).expect(201);
      expect(CheckoutResultResponseSchema.parse(created.body).data?.kind).toBe("subscription");
    });

    it("un prorrateo vencido que el cron aun no cerro no bloquea la regularizacion", async () => {
      await checkout("ownerB", { planSlug: "premium" }).expect(201);
      w.h.clock.advance(49 * HOUR);
      await w.setTenantStatus("b", "past_due");
      await checkout("ownerB", { planSlug: "base" }).expect(201);
    });
  });

  describe("6 · altas simultaneas y 4 · vencer el link si falla el guardado", () => {
    it("dos altas a la vez del mismo tenant: una crea la suscripcion, la otra recibe 409 y su preaprobacion huerfana se cancela", async () => {
      await withoutSubscription("b");
      let arrived = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Barrera: las dos leen "sin suscripcion" y llegan a Mercado Pago antes de que alguna guarde.
      w.provider.beforeCreateSubscription = async () => {
        arrived += 1;
        if (arrived >= 2) release();
        await gate;
      };
      const [first, second] = await Promise.all([
        checkout("ownerB", { planSlug: "base" }),
        checkout("ownerB", { planSlug: "premium" }),
      ]);
      expect([first.status, second.status].sort()).toEqual([201, 409]);
      const loser = first.status === 409 ? first : second;
      expect(loser.body.code).toBe("CONFLICT");
      const rows = await w.q<{ pendingProviderSubscriptionId: string }>(
        `SELECT * FROM "Subscription" WHERE "tenantId" = $1`,
        [w.tenantId.b],
      );
      expect(rows).toHaveLength(1);
      const created = w.provider.callsTo("createSubscription");
      expect(created).toHaveLength(2);
      const cancelled = w.provider.callsTo("cancelSubscription");
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]).toMatchObject({ method: "cancelSubscription" });
      expect((cancelled[0] as { id: string }).id).not.toBe(rows[0]!.pendingProviderSubscriptionId);
      // La cancelada es la huerfana y esta cancelada en el proveedor falso.
      expect(w.provider.subscription((cancelled[0] as { id: string }).id)?.status).toBe(
        "cancelled",
      );
    });

    it("si el guardado del prorrateo falla despues de crear la preferencia, el link se vence en Mercado Pago y no queda cobro", async () => {
      const original = w.provider.createPreference.bind(w.provider);
      // Despues de crear la preferencia desaparece el precio de lista: el disparador de la base rechaza el prorrateo.
      w.provider.createPreference = async (input) => {
        const created = await original(input);
        await w.q(`DELETE FROM "PlanPrice" WHERE "planId" = $1 AND "billingCycle" = 'monthly'`, [
          w.h.seed.plans.premium,
        ]);
        return created;
      };
      try {
        const res = await checkout("ownerB", { planSlug: "premium" });
        expect(res.status).toBe(500);
      } finally {
        w.provider.createPreference = original;
      }
      expect([...w.provider.preferences.values()].map((p) => p.expired)).toEqual([true]);
      expect((await charges("b")).filter((c) => c.kind === "proration")).toEqual([]);
    });
  });

  describe("3 · configuracion: pagada mientras se regenera o bonifica", () => {
    it("con la configuracion ya pagada, regenerar y bonificar son 409 y no queda auditoria de bonificacion", async () => {
      await withoutSetup("b");
      const dto = ChargeResponseSchema.parse((await createSetup("b", "base", "list")).body).data!;
      expect(outcome(await w.deliver(chargePayment(dto.id)))).toBe("applied");
      expect((await charges("b"))[0]).toMatchObject({ status: "paid" });
      expect((await createSetup("b", "premium", "call")).status).toBe(409);
      const waive = await w.admin("post", `${setupUrl("b")}/waive`, { reason: "piloto" });
      expect(waive.status).toBe(409);
      const audit = await w.q(
        `SELECT 1 FROM "AuditLog" WHERE "action" IN ('admin.charge.waive') AND "entityId" = $1`,
        [dto.id],
      );
      expect(audit).toEqual([]);
      expect((await charges("b")).map((c) => c.status)).toEqual(["paid"]);
    });
  });

  describe("10 · concurrencia (dos requests a la vez contra Postgres real)", () => {
    it("dos webhooks del MISMO pago en paralelo: se aplica una sola vez", async () => {
      await w.seedProviderSubscription("a", "2026-12-20");
      const payment = await w.paymentFor("a");
      w.provider.setPayment(payment);
      const [one, two] = await Promise.all([
        w.webhook(payment.providerPaymentId),
        w.webhook(payment.providerPaymentId),
      ]);
      expect([one.status, two.status]).toEqual([200, 200]);
      expect([outcome(one), outcome(two)].sort()).toEqual(["applied", "duplicate"]);
      const rows = (await w.payments("a")).filter(
        (p) => p.providerPaymentId === payment.providerPaymentId,
      );
      expect(rows).toHaveLength(1);
      expect(await alerts()).toEqual([]);
    });

    it("dos webhooks del mismo pago de un prorrateo en paralelo: el cobro se paga y el plan cambia una sola vez", async () => {
      await w.seedProviderSubscription("b", "2026-11-21");
      const dto = CheckoutResultResponseSchema.parse(
        (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
      ).data!;
      if (dto.kind !== "proration") throw new Error("prorrateo");
      const payment = chargePayment(dto.chargeId);
      w.provider.setPayment(payment);
      const [one, two] = await Promise.all([
        w.webhook(payment.providerPaymentId),
        w.webhook(payment.providerPaymentId),
      ]);
      expect([outcome(one), outcome(two)].sort()).toEqual(["applied", "duplicate"]);
      expect((await w.payments("b")).filter((p) => p.chargeId === dto.chargeId)).toHaveLength(1);
      expect((await charges("b"))[0]).toMatchObject({ status: "paid" });
    });

    it("el webhook del pago del prorrateo contra DELETE /billing/pending-change: sin interbloqueo y con un unico estado final coherente", async () => {
      for (let round = 0; round < 3; round += 1) {
        await w.reset();
        await w.signInRoot();
        await w.seedProviderSubscription("b", "2026-11-21");
        const dto = CheckoutResultResponseSchema.parse(
          (await checkout("ownerB", { planSlug: "premium" }).expect(201)).body,
        ).data!;
        if (dto.kind !== "proration") throw new Error("prorrateo");
        const payment = chargePayment(dto.chargeId);
        w.provider.setPayment(payment);
        const [hook, cancel] = await Promise.all([
          w.webhook(payment.providerPaymentId),
          cancelPending("ownerB"),
        ]);
        expect(hook.status, `webhook ronda ${String(round)}`).toBe(200);
        expect([200, 404], `cancelar ronda ${String(round)}`).toContain(cancel.status);
        const [charge] = await charges("b");
        const sub = await w.subscription("b");
        if (charge!.status === "paid") {
          // Gano el pago: el plan cambio y ya no habia nada que cancelar.
          expect(outcome(hook)).toBe("applied");
          expect(cancel.status).toBe(404);
          expect(sub.planId).toBe(w.h.seed.plans.premium);
        } else {
          // Gano la cancelacion: el pago queda registrado y retenido (devolucion manual), el plan no cambia.
          expect(charge!.status).toBe("canceled");
          expect(cancel.status).toBe(200);
          expect(outcome(hook)).toBe("anomaly");
          expect(sub.planId).toBe(w.h.seed.plans.base);
          expect(await alerts()).toContain("BillingChargeClosed");
        }
      }
    });

    it("el webhook del pago de la configuracion contra regenerarla: nunca quedan dos cobros activos ni un pago sobre uno cancelado", async () => {
      for (let round = 0; round < 3; round += 1) {
        await w.reset();
        await w.signInRoot();
        await withoutSetup("b");
        const first = ChargeResponseSchema.parse(
          (await createSetup("b", "base", "list")).body,
        ).data!;
        const payment = chargePayment(first.id);
        w.provider.setPayment(payment);
        const [hook, regenerate] = await Promise.all([
          w.webhook(payment.providerPaymentId),
          createSetup("b", "premium", "call"),
        ]);
        expect(hook.status).toBe(200);
        expect([201, 409]).toContain(regenerate.status);
        const rows = await charges("b");
        const paid = rows.filter((c) => c.status === "paid");
        expect(rows.filter((c) => c.status === "pending").length).toBeLessThanOrEqual(1);
        expect(paid.length).toBeLessThanOrEqual(1);
        if (paid.length === 1) {
          // Gano el pago: no se genero otro link.
          expect(paid[0]!.id).toBe(first.id);
          expect(outcome(hook)).toBe("applied");
          expect(regenerate.status).toBe(409);
          expect(rows).toHaveLength(1);
        } else {
          // Gano la regeneracion: el primero quedo cancelado, el pago retenido y hay un cobro pendiente nuevo.
          expect(regenerate.status).toBe(201);
          expect(outcome(hook)).toBe("anomaly");
          expect(rows.map((c) => c.status).sort()).toEqual(["canceled", "pending"]);
        }
      }
    });

    it("dos checkouts de upgrade del mismo tenant a la vez: uno crea el prorrateo y el otro recibe 409 (un cambio por vez)", async () => {
      const [one, two] = await Promise.all([
        checkout("ownerB", { planSlug: "premium" }),
        checkout("ownerB", { planSlug: "premium" }),
      ]);
      expect([one.status, two.status].sort()).toEqual([201, 409]);
      expect((await charges("b")).filter((c) => c.status === "pending")).toHaveLength(1);
      expect(w.provider.callsTo("createPreference")).toHaveLength(1);
    });
  });
});
