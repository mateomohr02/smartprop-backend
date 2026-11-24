import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { reconcilePayments } from "../../src/worker/jobs/reconcile-payments.js";
import { signMercadoPagoWebhook } from "../../src/integrations/mercadopago/index.js";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";
import { diffSnapshots, snapshotTenant } from "../../test-utils/isolation-world.js";

/**
 * Webhook de Mercado Pago y aplicacion de pagos (M8-03; SEC-03, FUN-10, L11, D24). Postgres real con RLS, dos tenants (A:
 * Premium, B: Base) y Mercado Pago FALSO: la prueba siembra lo que "el proveedor responde" y verifica que el codigo lo
 * CONSULTO antes de cambiar nada. El reloj del mundo es 2026-11-11 (Cordoba).
 */
describe("webhook de Mercado Pago (M8-03, SEC-03, FUN-10)", () => {
  let w: BillingWorld;

  beforeAll(async () => {
    w = await startBillingWorld({ billing: { webhookReplayPerHour: 3 } });
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.reset();
  });

  /** Foto de los dos tenants: lo que NO debe cambiar ante un rechazo. */
  const snapshots = async () => ({
    a: await snapshotTenant(w.h.migrator, w.tenantId.a),
    b: await snapshotTenant(w.h.migrator, w.tenantId.b),
  });
  /** Nada cambio en ningun tenant (salvo las filas de `ErrorLog` de una alerta, que se verifican aparte). */
  const expectUnchanged = async (
    before: Awaited<ReturnType<typeof snapshots>>,
    { allowAlerts = false }: { allowAlerts?: boolean } = {},
  ): Promise<void> => {
    const after = await snapshots();
    const keep = (changed: string[]): string[] =>
      changed.filter((table) => !(allowAlerts && table.startsWith("ErrorLog")));
    expect(keep(diffSnapshots(before.a, after.a))).toEqual([]);
    expect(keep(diffSnapshots(before.b, after.b))).toEqual([]);
  };
  const outcome = (res: { body: { data?: { outcome?: string } } }): string | undefined =>
    res.body.data?.outcome;
  /** Tenant A vencido (dia 0 = 2026-11-11 menos uno: pago vencio ayer) con el proximo cobro del proveedor en diciembre. */
  const overdueA = async (status = "past_due"): Promise<void> => {
    await w.setTenantStatus("a", status);
    await w.setPeriodEnd("a", "2026-11-10");
    await w.seedProviderSubscription("a", "2026-12-10");
  };

  describe("SEC-03 · la firma se verifica ANTES de todo, y un rechazo no cambia nada", () => {
    it("sin firma: 401, sin consultar a Mercado Pago y sin tocar ningun dato", async () => {
      const before = await snapshots();
      const payment = await w.paymentFor("a");
      w.provider.setPayment(payment);
      const res = await w.webhook(payment.providerPaymentId, { signature: null });
      expect(res.status).toBe(401);
      expect(w.provider.calls).toEqual([]);
      await expectUnchanged(before);
    });

    it("firma de OTRO secreto, mal formada, vacia o con ts alterado: 401 y nada cambia", async () => {
      const before = await snapshots();
      const payment = await w.paymentFor("a");
      w.provider.setPayment(payment);
      const id = payment.providerPaymentId;
      const ts = String(Math.floor(w.h.clock.now().getTime() / 1000));
      const good = signMercadoPagoWebhook({
        secret: w.webhookSecret,
        dataId: id,
        requestId: "req-test-1",
        ts,
      });
      const attempts: Array<string | null> = [
        signMercadoPagoWebhook({
          secret: ["otro", "secreto", "que", "no", "es", "el", "nuestro"].join("-"),
          dataId: id,
          requestId: "req-test-1",
          ts,
        }),
        "ts=1,v1=" + "0".repeat(64),
        "basura",
        "",
        good.replace(`ts=${ts}`, `ts=${String(Number(ts) + 1)}`),
        `${good},v1=${"a".repeat(64)}`,
      ];
      for (const signature of attempts) {
        const res = await w.webhook(id, { signature });
        expect(res.status, String(signature)).toBe(401);
      }
      expect(w.provider.calls).toEqual([]);
      await expectUnchanged(before);
    });

    it("una firma valida de OTRO pago (id distinto en la URL) o de otro request-id no sirve", async () => {
      const before = await snapshots();
      const payment = await w.paymentFor("a");
      w.provider.setPayment(payment);
      const ts = String(Math.floor(w.h.clock.now().getTime() / 1000));
      const forOther = signMercadoPagoWebhook({
        secret: w.webhookSecret,
        dataId: "111",
        requestId: "req-test-1",
        ts,
      });
      expect((await w.webhook(payment.providerPaymentId, { signature: forOther })).status).toBe(
        401,
      );
      expect((await w.webhook(payment.providerPaymentId, { requestId: null })).status).toBe(401);
      const forOtherRequest = signMercadoPagoWebhook({
        secret: w.webhookSecret,
        dataId: payment.providerPaymentId,
        requestId: "req-original",
        ts,
      });
      expect(
        (
          await w.webhook(payment.providerPaymentId, {
            signature: forOtherRequest,
            requestId: "req-otro",
          })
        ).status,
      ).toBe(401);
      expect(w.provider.calls).toEqual([]);
      await expectUnchanged(before);
    });

    it("una firma valida del secreto de OTRO despliegue no sirve", async () => {
      const closed = await startBillingWorld({});
      try {
        // Un mundo con un secreto distinto: la firma del mundo `w` no es valida alli.
        const payment = await closed.paymentFor("a");
        const res = await closed.webhook(payment.providerPaymentId, { secret: w.webhookSecret });
        expect(res.status).toBe(401);
      } finally {
        await closed.close();
      }
    });

    it("el webhook es publico: no pide sesion ni firma del sitio (ni las acepta como sustituto de la firma de Mercado Pago)", async () => {
      const payment = await w.paymentFor("a");
      const res = await w
        .webhook(payment.providerPaymentId, { signature: null })
        .set(w.w.as("ownerA"));
      expect(res.status).toBe(401);
    });

    it("con firma valida pero cuerpo invalido: 400 y nada cambia; con un tipo que no usamos: 200 sin consultar", async () => {
      const before = await snapshots();
      for (const body of [
        {},
        { type: 5 },
        { type: "payment" },
        { type: "payment", data: {} },
        { type: "payment", data: { id: "a b;c" } },
      ]) {
        const res = await w.webhook("123", { body });
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
      const ignored = await w.webhook("123", { body: { type: "plan", data: { id: "123" } } });
      expect(ignored.status).toBe(200);
      expect(outcome(ignored)).toBe("ignored");
      expect(w.provider.calls).toEqual([]);
      await expectUnchanged(before);
    });

    it("el id del cuerpo debe ser el de la URL que firmo Mercado Pago; sin `data.id` en la URL tampoco se procesa", async () => {
      const before = await snapshots();
      const mismatched = await w.webhook("111", { body: { type: "payment", data: { id: "222" } } });
      expect(mismatched.status).toBe(400);
      const noUrlId = await w.webhook("111", {
        dataId: null,
        body: { type: "payment", data: { id: "111" } },
      });
      expect(noUrlId.status).toBe(400);
      expect(w.provider.calls).toEqual([]);
      await expectUnchanged(before);
    });

    it("el cuerpo NUNCA es la fuente del estado: un cuerpo que dice `approved` con la API diciendo `rejected` no cambia estados", async () => {
      await overdueA("past_due");
      const payment = await w.paymentFor("a", { status: "rejected", approvedAt: null });
      w.provider.setPayment(payment);
      const res = await w.webhook(payment.providerPaymentId, {
        body: {
          type: "payment",
          action: "payment.updated",
          data: { id: payment.providerPaymentId },
          status: "approved",
          transaction_amount: 222200,
          external_reference: payment.externalReference,
          live_mode: true,
        },
      });
      expect(res.status).toBe(200);
      // Se CONSULTO el pago a la API antes de decidir (y no se uso nada del cuerpo).
      expect(w.provider.calls.map((call) => call.method)).toEqual(["getPayment"]);
      expect(await w.tenantStatus("a")).toBe("past_due");
      expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-11-10");
    });

    it("un pago RECHAZADO se registra pero no cambia ningun estado, en ningun estado del tenant (SEC-03, D24)", async () => {
      for (const status of ["active", "past_due", "blocked", "site_suspended", "canceled"]) {
        await w.reset();
        await w.setTenantStatus("a", status);
        await w.setPeriodEnd("a", "2026-11-10");
        await w.seedProviderSubscription("a", "2026-12-10");
        const before = await snapshotTenant(w.h.migrator, w.tenantId.b);
        const subBefore = await w.subscription("a");
        const payment = await w.paymentFor("a", { status: "rejected", approvedAt: null });
        const res = await w.deliver(payment);
        expect(res.status, status).toBe(200);
        expect(await w.tenantStatus("a"), status).toBe(status);
        expect(await w.subscription("a"), status).toEqual(subBefore);
        const rows = await w.payments("a");
        expect(
          rows.find((row) => row.providerPaymentId === payment.providerPaymentId),
        ).toMatchObject({
          status: "rejected",
          paidAt: null,
        });
        expect(diffSnapshots(before, await snapshotTenant(w.h.migrator, w.tenantId.b))).toEqual([]);
        // Un rechazo no consulta la suscripcion (no hay periodo que fijar).
        expect(w.provider.calls.map((call) => call.method)).toEqual(["getPayment"]);
      }
    });

    it("pendiente, cancelado, reembolsado y contracargo tampoco cambian estados", async () => {
      await overdueA("blocked");
      for (const status of ["pending", "cancelled", "refunded", "charged_back"] as const) {
        const payment = await w.paymentFor("a", { status, approvedAt: null });
        expect((await w.deliver(payment)).status, status).toBe(200);
        expect(await w.tenantStatus("a"), status).toBe("blocked");
        expect((await w.subscription("a")).currentPeriodEnd, status).toBe("2026-11-10");
      }
    });
  });

  describe("pago aprobado: periodo, estado y consulta a la API", () => {
    it("aplica el pago: registra el Payment, cubre hasta el dia anterior al proximo cobro y activa al tenant", async () => {
      await overdueA("past_due");
      const payment = await w.paymentFor("a");
      const res = await w.deliver(payment);
      expect(res.status).toBe(200);
      expect(outcome(res)).toBe("applied");
      // Consulto el pago y la suscripcion a la API de MP; la suscripcion se consulta antes de abrir la transaccion.
      expect(w.provider.calls.map((call) => call.method)).toEqual([
        "getPayment",
        "getSubscription",
      ]);
      expect(await w.subscription("a")).toMatchObject({
        status: "active",
        currentPeriodEnd: "2026-12-09",
      });
      expect(await w.tenantStatus("a")).toBe("active");
      const row = (await w.payments("a")).find(
        (p) => p.providerPaymentId === payment.providerPaymentId,
      );
      expect(row).toMatchObject({ status: "approved", amount: payment.amount, currency: "ARS" });
      expect(row?.paidAt).not.toBeNull();
      expect(row?.appliedKey).toBe(`mp:payment:${payment.providerPaymentId}:approved`);
    });

    it("FUN-10 · un pago a tiempo en cualquier estado de mora (past_due, blocked, site_suspended) vuelve a `active`", async () => {
      for (const status of ["past_due", "blocked", "site_suspended"]) {
        await w.reset();
        await overdueA(status);
        const res = await w.deliver(await w.paymentFor("a"));
        expect(res.status, status).toBe(200);
        expect(await w.tenantStatus("a"), status).toBe("active");
        expect((await w.subscription("a")).currentPeriodEnd, status).toBe("2026-12-09");
      }
    });

    it("un tenant `active` renueva: el periodo se corre y sigue `active`", async () => {
      await w.seedProviderSubscription("a", "2026-12-20");
      // Renovacion el dia siguiente al fin del periodo pagado (2026-11-20): cubre un ciclo mas.
      await w.deliver(
        await w.paymentFor("a", {
          createdAt: "2026-11-21T12:00:00.000Z",
          approvedAt: "2026-11-21T12:00:05.000Z",
        }),
      );
      expect(await w.tenantStatus("a")).toBe("active");
      expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-12-19");
    });

    it("un tenant `canceled` o `purged` NO se reactiva por un pago (L11: recontratacion): se registra, sin efectos y con alerta", async () => {
      for (const status of ["canceled", "purged"]) {
        await w.reset();
        await overdueA(status);
        const subBefore = await w.subscription("a");
        const res = await w.deliver(await w.paymentFor("a"));
        expect(res.status, status).toBe(200);
        expect(outcome(res), status).toBe("anomaly");
        expect(await w.tenantStatus("a"), status).toBe(status);
        expect(await w.subscription("a"), status).toEqual(subBefore);
        expect((await w.payments("a")).length, status).toBe(2);
        expect(
          (await w.billingAlerts()).map((alert) => alert.errorType),
          status,
        ).toEqual(["BillingApprovedOnInactiveTenant"]);
      }
    });

    it("un tenant `provisioning` (alta recien pagada) activa la suscripcion pero sigue `provisioning` hasta el onboarding", async () => {
      await w.setTenantStatus("a", "provisioning");
      await w.setPeriodEnd("a", null);
      await w.seedProviderSubscription("a", "2026-12-10");
      await w.deliver(await w.paymentFor("a"));
      expect(await w.tenantStatus("a")).toBe("provisioning");
      expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-12-09");
    });

    it("el periodo pagado debe cubrir hoy para reactivar: un pago viejo visto tarde no reactiva ni acorta el periodo", async () => {
      await w.setTenantStatus("a", "past_due");
      await w.setPeriodEnd("a", "2026-11-10");
      // El proximo cobro informado ya paso: el periodo que cubre ese pago no incluye hoy (2026-11-11).
      await w.seedProviderSubscription("a", "2026-11-05");
      const res = await w.deliver(await w.paymentFor("a"));
      expect(res.status).toBe(200);
      expect(await w.tenantStatus("a")).toBe("past_due");
      expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-11-10");
    });

    it("un monto distinto al que se cobra al tenant se registra sin efectos y alerta (el precio lo fija la API, no el pago)", async () => {
      await overdueA("past_due");
      const subBefore = await w.subscription("a");
      const payment = await w.paymentFor("a", { amount: 100 });
      const res = await w.deliver(payment);
      expect(outcome(res)).toBe("anomaly");
      expect(await w.tenantStatus("a")).toBe("past_due");
      expect(await w.subscription("a")).toEqual(subBefore);
      expect((await w.billingAlerts()).map((alert) => alert.errorType)).toEqual([
        "BillingAmountMismatch",
      ]);
      // Mensaje fijo: ni el monto ni el id del pago salen en la alerta.
      const [log] = await w.q<{ message: string }>(
        `SELECT "message" FROM "ErrorLog" WHERE "errorType" = 'BillingAmountMismatch'`,
      );
      expect(log?.message).not.toMatch(/\d{3,}/);
    });

    it("un reembolso o contracargo posterior actualiza el pago pero no revierte el periodo ni el estado (D24)", async () => {
      await overdueA("past_due");
      const payment = await w.paymentFor("a");
      await w.deliver(payment);
      const afterApproval = await w.subscription("a");
      for (const status of ["refunded", "charged_back"] as const) {
        const res = await w.deliver({ ...payment, status });
        expect(res.status).toBe(200);
        expect(outcome(res)).toBe("applied");
        expect(
          (await w.payments("a")).find((p) => p.providerPaymentId === payment.providerPaymentId)
            ?.status,
        ).toBe(status);
        expect(await w.subscription("a")).toEqual(afterApproval);
        expect(await w.tenantStatus("a")).toBe("active");
      }
    });
  });

  describe("idempotencia (FUN-10): replay, concurrencia y repeticion masiva", () => {
    it("el mismo webhook dos veces: se aplica UNA vez; el periodo y el pago no se duplican", async () => {
      await overdueA("past_due");
      const payment = await w.paymentFor("a");
      expect(outcome(await w.deliver(payment))).toBe("applied");
      const afterFirst = await w.subscription("a");
      expect(outcome(await w.deliver(payment))).toBe("duplicate");
      expect(await w.subscription("a")).toEqual(afterFirst);
      expect(
        (await w.payments("a")).filter((p) => p.providerPaymentId === payment.providerPaymentId),
      ).toHaveLength(1);
      expect(await w.tenantStatus("a")).toBe("active");
    });

    it("dos entregas SIMULTANEAS del mismo pago: una aplica y la otra es duplicada", async () => {
      await overdueA("past_due");
      const payment = await w.paymentFor("a");
      w.provider.setPayment(payment);
      const [first, second] = await Promise.all([
        w.webhook(payment.providerPaymentId),
        w.webhook(payment.providerPaymentId),
      ]);
      expect([outcome(first), outcome(second)].sort()).toEqual(["applied", "duplicate"]);
      expect(
        (await w.payments("a")).filter((p) => p.providerPaymentId === payment.providerPaymentId),
      ).toHaveLength(1);
      expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-12-09");
    });

    it("una repeticion de un pago ya aprobado completa un cambio de `Tenant.status` que quedo pendiente (reintento tras una caida)", async () => {
      await overdueA("past_due");
      const payment = await w.paymentFor("a");
      await w.deliver(payment);
      // Simula la caida entre las dos transacciones: el pago quedo aplicado pero el tenant sigue vencido.
      await w.setTenantStatus("a", "blocked");
      await w.setPeriodEnd("a", "2026-12-09");
      expect(outcome(await w.deliver(payment))).toBe("duplicate");
      expect(await w.tenantStatus("a")).toBe("active");
    });

    it("un pago ya aplicado reentregado despues de un cambio de precio sigue siendo `duplicate` (no se reevalua el monto)", async () => {
      await overdueA("past_due");
      const payment = await w.paymentFor("a");
      expect(outcome(await w.deliver(payment))).toBe("applied");
      const afterFirst = await w.subscription("a");
      // El plan cambia de precio (o el tenant pasa a otro): el monto vigente ya no es el del pago viejo.
      await w.q(
        `UPDATE "Subscription" SET "priceSnapshot" = "priceSnapshot" + 1000 WHERE "tenantId" = $1`,
        [w.h.seed.a.id],
      );
      const changed = await w.subscription("a");
      const res = await w.deliver(payment);
      expect(outcome(res)).toBe("duplicate");
      expect(await w.subscription("a")).toEqual(changed);
      expect(changed.currentPeriodEnd).toBe(afterFirst.currentPeriodEnd);
      expect(await w.tenantStatus("a")).toBe("active");
    });

    it("un pago del plan anterior (ya aplicado) reentregado tras un cambio de plan es `duplicate`, no anomalia", async () => {
      await overdueA("past_due");
      const old = await w.paymentFor("a");
      expect(outcome(await w.deliver(old))).toBe("applied");
      // Cambio de plan: el precio vigente es otro.
      await w.q(`UPDATE "Subscription" SET "priceSnapshot" = 999999 WHERE "tenantId" = $1`, [
        w.h.seed.a.id,
      ]);
      expect(outcome(await w.deliver(old))).toBe("duplicate");
      const [row] = await w.q<{ appliedKey: string }>(
        `SELECT "appliedKey" FROM "Payment" WHERE "providerPaymentId" = $1`,
        [old.providerPaymentId],
      );
      expect(row!.appliedKey.endsWith(":held")).toBe(false);
    });

    it("la repeticion masiva de una notificacion identica se descarta sin consultar a Mercado Pago (tope por hora)", async () => {
      await w.seedProviderSubscription("a", "2026-12-10");
      const payment = await w.paymentFor("a");
      w.provider.setPayment(payment);
      for (let i = 0; i < 3; i += 1)
        expect((await w.webhook(payment.providerPaymentId)).status).toBe(200);
      const consultsBefore = w.provider.callsTo("getPayment").length;
      const res = await w.webhook(payment.providerPaymentId);
      expect(res.status).toBe(200);
      expect(outcome(res)).toBe("replay");
      expect(w.provider.callsTo("getPayment")).toHaveLength(consultsBefore);
      // Otra notificacion (otro id) no se ve afectada.
      const other = await w.paymentFor("a");
      expect(outcome(await w.deliver(other))).not.toBe("replay");
    });
  });

  describe("tenant resuelto por el id del proveedor, nunca por un dato del request", () => {
    it("un pago de un id de suscripcion desconocido: 200 sin cambios; sin id de suscripcion en el pago: 200 sin cambios", async () => {
      const before = await snapshots();
      const payment = await w.paymentFor("a", { providerSubscriptionId: "mp-sub-que-no-existe" });
      expect(outcome(await w.deliver(payment))).toBe("unmatched");
      const noSub = await w.paymentFor("a", { providerSubscriptionId: null });
      expect(outcome(await w.deliver(noSub))).toBe("unmatched");
      // Una notificacion firmada hace 4 minutos (dentro de la tolerancia de la firma, fuera de la ventana de reintento).
      const fourMinutesAgo = String(Math.floor(w.h.clock.now().getTime() / 1000) - 240);
      expect(outcome(await w.webhook("999999", { ts: fourMinutesAgo }))).toBe("unmatched");
      await expectUnchanged(before);
    });

    it("un pago que Mercado Pago aun no devuelve (404) con una notificacion RECIENTE responde 503 para que reintente; cuando Mercado Pago ya lo tiene, se aplica", async () => {
      const before = await snapshots();
      const fresh = await w.webhook("999999");
      expect(fresh.status).toBe(503);
      await expectUnchanged(before);
      // Reintento: el pago ya se puede consultar y se aplica una sola vez.
      const payment = await w.paymentFor("a");
      await w.seedProviderSubscription("a", "2026-12-20");
      const res = await w.deliver(payment);
      expect(res.status).toBe(200);
      expect(outcome(res)).toBe("applied");
    });

    it("el pago de la suscripcion de B solo cambia a B, y el de A solo a A", async () => {
      await w.setTenantStatus("a", "past_due");
      await w.setTenantStatus("b", "past_due");
      for (const tenant of ["a", "b"] as const) {
        await w.setPeriodEnd(tenant, "2026-11-10");
        await w.seedProviderSubscription(tenant, "2026-12-10");
      }
      const beforeA = await snapshotTenant(w.h.migrator, w.tenantId.a);
      await w.deliver(await w.paymentFor("b"));
      expect(await w.tenantStatus("b")).toBe("active");
      expect(await w.tenantStatus("a")).toBe("past_due");
      expect(diffSnapshots(beforeA, await snapshotTenant(w.h.migrator, w.tenantId.a))).toEqual([]);
      const beforeB = await snapshotTenant(w.h.migrator, w.tenantId.b);
      await w.deliver(await w.paymentFor("a"));
      expect(await w.tenantStatus("a")).toBe("active");
      expect(diffSnapshots(beforeB, await snapshotTenant(w.h.migrator, w.tenantId.b))).toEqual([]);
    });

    it("un pago que nombra la suscripcion de A con la referencia externa de B no se aplica a nadie y alerta", async () => {
      await overdueA("past_due");
      await w.setTenantStatus("b", "past_due");
      await w.setPeriodEnd("b", "2026-11-10");
      const before = await snapshots();
      const [subB] = await w.q<{ id: string }>(
        `SELECT "id" FROM "Subscription" WHERE "tenantId" = $1`,
        [w.tenantId.b],
      );
      const forged = await w.paymentFor("a", { externalReference: `sub:${subB!.id}` });
      const res = await w.deliver(forged);
      expect(res.status).toBe(200);
      expect(outcome(res)).toBe("anomaly");
      await expectUnchanged(before, { allowAlerts: true });
      expect(await w.billingAlerts()).toEqual([
        { errorType: "BillingReferenceMismatch", tenantId: w.tenantId.a },
      ]);
    });

    it("una referencia externa mal formada, con el tenantId o ausente no se aplica", async () => {
      await overdueA("past_due");
      const before = await snapshots();
      for (const externalReference of [
        null,
        "",
        "sub:no-es-uuid",
        `tenant:${w.tenantId.a}`,
        `sub:${randomUUID()}`,
        `${w.tenantId.a}`,
      ]) {
        const res = await w.deliver(await w.paymentFor("a", { externalReference }));
        expect(outcome(res), String(externalReference)).toBe("anomaly");
      }
      await expectUnchanged(before, { allowAlerts: true });
    });

    it("un id de pago que ya pertenece a OTRO tenant no se aplica a este (conflicto) y no cambia al otro", async () => {
      await overdueA("past_due");
      const beforeB = await snapshotTenant(w.h.migrator, w.tenantId.b);
      // El pago sembrado de B (mp-pay-b-semilla) reaparece nombrando la suscripcion de A.
      const stolen = await w.paymentFor("a", { providerPaymentId: w.h.seed.b.providerPaymentId });
      const res = await w.deliver(stolen);
      expect(outcome(res)).toBe("anomaly");
      expect(await w.tenantStatus("a")).toBe("past_due");
      expect(diffSnapshots(beforeB, await snapshotTenant(w.h.migrator, w.tenantId.b))).toEqual([]);
      expect((await w.billingAlerts()).map((alert) => alert.errorType)).toEqual([
        "BillingPaymentConflict",
      ]);
    });
  });

  describe("Mercado Pago caido o incompleto: 503, reintentable, sin cambios", () => {
    it("si la API no responde, 503 y nada cambia; al volver, el mismo webhook se aplica", async () => {
      await overdueA("past_due");
      const before = await snapshots();
      const payment = await w.paymentFor("a");
      w.provider.setPayment(payment);
      w.provider.unavailable = true;
      const down = await w.webhook(payment.providerPaymentId);
      expect(down.status).toBe(503);
      expect(down.body.message).toBe("Servicio no disponible");
      await expectUnchanged(before);
      w.provider.unavailable = false;
      expect(outcome(await w.webhook(payment.providerPaymentId))).toBe("applied");
      expect(await w.tenantStatus("a")).toBe("active");
    });

    it("un pago aprobado sin proximo cobro informado no se aprueba a ciegas: 503 y sin registrar nada", async () => {
      await overdueA("past_due");
      await w.seedProviderSubscription("a", null);
      const before = await snapshots();
      const res = await w.deliver(await w.paymentFor("a"));
      expect(res.status).toBe(503);
      await expectUnchanged(before);
    });

    it("la respuesta de error no filtra datos de Mercado Pago ni del tenant", async () => {
      w.provider.unavailable = true;
      const res = await w.webhook("123");
      expect(JSON.stringify(res.body)).not.toMatch(
        /mercadopago\.com|token|@|[0-9a-f]{8}-[0-9a-f]{4}/i,
      );
    });
  });

  describe("suscripcion y datos personales", () => {
    it("`subscription_preapproval` se consulta pero no cambia ningun estado", async () => {
      await overdueA("blocked");
      const before = await snapshots();
      const res = await w.webhook("mp-sub-a-semilla", { type: "subscription_preapproval" });
      expect(res.status).toBe(200);
      expect(outcome(res)).toBe("ignored");
      expect(w.provider.calls.map((call) => call.method)).toEqual(["getSubscription"]);
      await expectUnchanged(before);
    });

    it("`subscription_authorized_payment` consulta el cobro recurrente (distinto recurso) y lo aplica igual", async () => {
      await overdueA("past_due");
      const payment = await w.paymentFor("a");
      w.provider.setPaymentAs("authorized_payment", "ap-555", payment);
      const res = await w.webhook("ap-555", { type: "subscription_authorized_payment" });
      expect(res.status).toBe(200);
      expect(w.provider.callsTo("getPayment")[0]).toMatchObject({
        id: "ap-555",
        kind: "authorized_payment",
      });
      expect(await w.tenantStatus("a")).toBe("active");
    });

    it("el outbox, el ErrorLog y el AuditLog no guardan datos de pago ni personales", async () => {
      await overdueA("past_due");
      await w.deliver(await w.paymentFor("a", { amount: 7 }));
      await w.deliver(await w.paymentFor("a", { externalReference: "sub:x" }));
      const text = JSON.stringify([
        await w.q(`SELECT "payload","idempotencyKey" FROM "OutboxJob"`),
        await w.q(
          `SELECT "message","stack","route" FROM "ErrorLog" WHERE "errorType" LIKE 'Billing%'`,
        ),
        await w.q(
          `SELECT * FROM "AuditLog" WHERE "entity" ILIKE '%payment%' OR "entity" ILIKE '%subscription%'`,
        ),
      ]);
      expect(text).not.toMatch(/mp-pay-|mp-sub-|@example\.com|tarjeta|card/i);
    });
  });

  describe("revision de seguridad de M8-03: ts, monto fijado, retenidos y periodo acotado", () => {
    const signNow = () => Math.floor(w.h.clock.now().getTime() / 1000);

    it("rechaza con 401 un `ts` fuera de +-5 minutos (pasado o futuro) aunque el HMAC sea valido; acepta segundos y milisegundos dentro de la ventana", async () => {
      await overdueA("past_due");
      const before = await snapshots();
      const payment = await w.paymentFor("a");
      w.provider.setPayment(payment);
      const id = payment.providerPaymentId;
      for (const offset of [-301, 301, -3600, 86_400]) {
        const res = await w.webhook(id, { ts: String(signNow() + offset) });
        expect(res.status, String(offset)).toBe(401);
      }
      expect(w.provider.calls).toEqual([]);
      await expectUnchanged(before);
      expect((await w.webhook(id, { ts: String(signNow() - 299) })).status).toBe(200);
      // Mercado Pago manda el ts en milisegundos.
      expect((await w.webhook(id, { ts: String(w.h.clock.now().getTime() + 1000) })).status).toBe(
        200,
      );
    });

    it("el monto esperado de un alta o cambio de plan es el FIJADO en el checkout, no el Plan.priceAmount vigente al cobrar", async () => {
      // D43: un cambio de plan programado (A: Premium -> Base, rige al fin del periodo) es lo que deja un cambio pendiente.
      await w.post("ownerA", "/api/v1/billing/checkout", { planSlug: "base" }).expect(201);
      const [pend] = await w.q<{ pendingPriceSnapshot: number }>(
        `SELECT "pendingPriceSnapshot" FROM "Subscription" WHERE "tenantId" = $1`,
        [w.tenantId.a],
      );
      expect(pend!.pendingPriceSnapshot).toBe(111_100);
      // La lista de precios cambia despues del checkout.
      await w.setMonthlyPrice("base", 999_000);
      w.provider.setSubscription({
        ...w.provider.subscription("fake-preapproval-1")!,
        status: "authorized",
        nextPaymentDay: "2026-12-11",
      });
      // Un pago al precio NUEVO de lista no coincide con el que se fijo: anomalia, sin efectos.
      const wrong = await w.paymentFor("a", {
        providerSubscriptionId: "fake-preapproval-1",
        amount: 999_000,
      });
      expect(outcome(await w.deliver(wrong))).toBe("anomaly");
      expect((await w.subscription("a")).planId).toBe(w.h.seed.plans.premium);
      // El pago al precio fijado se acepta y ese es el precio que rige.
      const right = await w.paymentFor("a", {
        providerSubscriptionId: "fake-preapproval-1",
        amount: 111_100,
      });
      expect(outcome(await w.deliver(right))).toBe("applied");
      expect(await w.subscription("a")).toMatchObject({
        planId: w.h.seed.plans.base,
        priceSnapshot: 111_100,
        pendingPriceSnapshot: null,
      });
    });

    it("un aprobado con anomalia queda RETENIDO (no fija la clave de approved) y se reevalua al reentregarlo cuando la causa se resuelve", async () => {
      await overdueA("canceled");
      const payment = await w.paymentFor("a");
      expect(outcome(await w.deliver(payment))).toBe("anomaly");
      const keyOf = async () =>
        (
          await w.q<{ appliedKey: string; status: string }>(
            `SELECT "appliedKey","status" FROM "Payment" WHERE "providerPaymentId" = $1`,
            [payment.providerPaymentId],
          )
        )[0]!;
      expect(await keyOf()).toEqual({
        status: "approved",
        appliedKey: `mp:payment:${payment.providerPaymentId}:approved:held`,
      });
      // Reentregado mientras la causa sigue: vuelve a informar la anomalia, sin efectos.
      expect(outcome(await w.deliver(payment))).toBe("anomaly");
      expect(await w.tenantStatus("a")).toBe("canceled");
      // Revision manual (recontratacion): el tenant vuelve a mora y el reintento lo aplica.
      await w.setTenantStatus("a", "past_due");
      expect(outcome(await w.deliver(payment))).toBe("applied");
      expect(await w.tenantStatus("a")).toBe("active");
      expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-12-09");
      expect((await keyOf()).appliedKey).toBe(`mp:payment:${payment.providerPaymentId}:approved`);
    });

    it("la conciliacion tambien reevalua un pago retenido tras la revision manual", async () => {
      // (la conciliacion no recorre tenants purgados: la causa se prueba con `canceled`)
      await overdueA("canceled");
      const payment = await w.paymentFor("a");
      w.provider.setPayment(payment);
      const run = () =>
        reconcilePayments({ sequelize: w.h.sequelize, provider: w.provider }, w.h.clock, {});
      expect((await run()).unmatched).toBeGreaterThanOrEqual(1);
      expect(await w.tenantStatus("a")).toBe("canceled");
      await w.setTenantStatus("a", "past_due");
      expect((await run()).repaired).toBe(1);
      expect(await w.tenantStatus("a")).toBe("active");
    });

    it("un monto distinto tambien queda retenido", async () => {
      await overdueA("past_due");
      const payment = await w.paymentFor("a", { amount: 5 });
      await w.deliver(payment);
      const [row] = await w.q<{ appliedKey: string }>(
        `SELECT "appliedKey" FROM "Payment" WHERE "providerPaymentId" = $1`,
        [payment.providerPaymentId],
      );
      expect(row!.appliedKey.endsWith(":held")).toBe(true);
    });

    it("el periodo se acota con la fecha del propio pago: un pago viejo recuperado tarde no cubre el ciclo actual", async () => {
      await w.setPeriodEnd("a", "2026-12-20");
      // Mercado Pago ya informa el cobro de enero, pero este pago es de octubre y nunca se registro.
      await w.seedProviderSubscription("a", "2027-01-21");
      const old = await w.paymentFor("a", {
        createdAt: "2026-10-21T12:00:00.000Z",
        approvedAt: "2026-10-21T12:00:05.000Z",
      });
      expect(outcome(await w.deliver(old))).toBe("applied");
      expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-12-20");
    });

    it("el periodo no pasa de un ciclo desde el dia del pago aunque el proximo cobro informado sea posterior", async () => {
      await w.setTenantStatus("a", "past_due");
      await w.setPeriodEnd("a", "2026-11-10");
      await w.seedProviderSubscription("a", "2027-01-10");
      await w.deliver(await w.paymentFor("a"));
      // Pagado el 2026-11-11: cubre hasta 2026-12-10, no hasta 2027-01-09.
      expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-12-10");
    });

    it("un pago tardio no cubre mas que el proximo cobro informado", async () => {
      await w.setTenantStatus("a", "past_due");
      await w.setPeriodEnd("a", "2026-11-04");
      await w.seedProviderSubscription("a", "2026-12-05");
      await w.deliver(await w.paymentFor("a"));
      expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-12-04");
    });
  });
});
