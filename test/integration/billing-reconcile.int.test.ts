import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createErrorLogService } from "../../src/shared/errorlog/index.js";
import { reconcilePayments } from "../../src/worker/jobs/reconcile-payments.js";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";
import { diffSnapshots, snapshotTenant } from "../../test-utils/isolation-world.js";

/**
 * Conciliacion diaria con Mercado Pago (D16, M8-03): compara los pagos del proveedor con la base y aplica, por el camino
 * del webhook, los que se perdieron. Idempotente, con el reloj inyectado, una transaccion por tenant y sin tocar a los
 * demas. Postgres real con RLS y Mercado Pago falso.
 */
describe("job billing-reconcile (M8-03)", () => {
  let w: BillingWorld;

  beforeAll(async () => {
    w = await startBillingWorld();
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.reset();
  });

  const run = (options: { tenantIds?: string[]; lookbackDays?: number } = {}) =>
    reconcilePayments(
      {
        sequelize: w.h.sequelize,
        provider: w.provider,
        errorLog: createErrorLogService({ sequelize: w.h.sequelize, clock: w.h.clock }),
        ...(options.lookbackDays === undefined ? {} : { lookbackDays: options.lookbackDays }),
      },
      w.h.clock,
      options.tenantIds ? { tenantIds: options.tenantIds } : {},
    );
  /** A venció ayer; Mercado Pago ya cobró (aprobado) pero el webhook se perdió. */
  const lostWebhookForA = async () => {
    await w.setTenantStatus("a", "past_due");
    await w.setPeriodEnd("a", "2026-11-10");
    await w.seedProviderSubscription("a", "2026-12-10");
    const payment = await w.paymentFor("a");
    w.provider.setPayment(payment);
    return payment;
  };

  it("aplica el pago aprobado cuyo webhook se perdio: registra el Payment, cubre el periodo y reactiva al tenant", async () => {
    const payment = await lostWebhookForA();
    const summary = await run();
    expect(summary).toMatchObject({
      tenants: 2,
      providerPayments: 1,
      repaired: 1,
      inSync: 0,
      unmatched: 0,
      tenantErrors: 0,
    });
    expect(await w.tenantStatus("a")).toBe("active");
    expect(await w.subscription("a")).toMatchObject({
      currentPeriodEnd: "2026-12-09",
      status: "active",
    });
    expect((await w.payments("a")).map((row) => row.providerPaymentId)).toContain(
      payment.providerPaymentId,
    );
  });

  it("es idempotente: correrlo de nuevo no cambia nada (el pago ya esta al dia)", async () => {
    await lostWebhookForA();
    await run();
    const before = {
      a: await snapshotTenant(w.h.migrator, w.tenantId.a),
      b: await snapshotTenant(w.h.migrator, w.tenantId.b),
    };
    const again = await run();
    expect(again).toMatchObject({ repaired: 0, inSync: 1, tenantErrors: 0 });
    expect(diffSnapshots(before.a, await snapshotTenant(w.h.migrator, w.tenantId.a))).toEqual([]);
    expect(diffSnapshots(before.b, await snapshotTenant(w.h.migrator, w.tenantId.b))).toEqual([]);
  });

  it("un pago rechazado en el proveedor se registra pero no cambia estados (mismas reglas que el webhook)", async () => {
    await w.setTenantStatus("a", "blocked");
    await w.setPeriodEnd("a", "2026-11-10");
    await w.seedProviderSubscription("a", "2026-12-10");
    w.provider.setPayment(await w.paymentFor("a", { status: "rejected", approvedAt: null }));
    const summary = await run();
    expect(summary.repaired).toBe(1);
    expect(await w.tenantStatus("a")).toBe("blocked");
    expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-11-10");
  });

  it("si la base dice approved y el proveedor ya informa un reembolso, actualiza el pago sin tocar estados", async () => {
    await w.seedProviderSubscription("a", "2026-12-10");
    w.provider.setPayment(
      await w.paymentFor("a", {
        providerPaymentId: w.h.seed.a.providerPaymentId,
        status: "refunded",
        createdAt: w.h.clock.now().toISOString(),
      }),
    );
    const subBefore = await w.subscription("a");
    const summary = await run();
    expect(summary.repaired).toBe(1);
    const row = (await w.payments("a")).find(
      (p) => p.providerPaymentId === w.h.seed.a.providerPaymentId,
    );
    expect(row?.status).toBe("refunded");
    expect(await w.subscription("a")).toEqual(subBefore);
  });

  it("cuenta lo que la base tiene y el proveedor ya no informa, sin tocarlo", async () => {
    const summary = await run();
    // Los pagos sembrados de A y de B no estan en el proveedor.
    expect(summary).toMatchObject({ providerPayments: 0, missingAtProvider: 2, repaired: 0 });
    expect((await w.payments("a")).length).toBe(1);
    expect((await w.payments("b")).length).toBe(1);
  });

  it("solo recorre los tenants pedidos: con A, el pago perdido de B no se toca (SEC-09/SEC-12)", async () => {
    await w.setTenantStatus("b", "past_due");
    await w.setPeriodEnd("b", "2026-11-10");
    await w.seedProviderSubscription("b", "2026-12-10");
    w.provider.setPayment(await w.paymentFor("b"));
    const beforeB = await snapshotTenant(w.h.migrator, w.tenantId.b);
    const summary = await run({ tenantIds: [w.tenantId.a] });
    expect(summary.tenants).toBe(1);
    expect(diffSnapshots(beforeB, await snapshotTenant(w.h.migrator, w.tenantId.b))).toEqual([]);
    expect(await w.tenantStatus("b")).toBe("past_due");
    // Con todos, B se concilia en SU transaccion.
    await run();
    expect(await w.tenantStatus("b")).toBe("active");
  });

  it("los pagos fuera de la ventana de dias no se consideran (el reloj sale del Clock inyectado)", async () => {
    await w.setTenantStatus("a", "past_due");
    await w.setPeriodEnd("a", "2026-11-10");
    await w.seedProviderSubscription("a", "2026-12-10");
    // Creado hace 100 dias respecto del reloj del mundo.
    w.provider.setPayment(await w.paymentFor("a", { createdAt: "2026-08-01T12:00:00.000Z" }));
    expect((await run({ lookbackDays: 40 })).providerPayments).toBe(0);
    expect(await w.tenantStatus("a")).toBe("past_due");
    expect((await run({ lookbackDays: 120 })).repaired).toBe(1);
  });

  it("si Mercado Pago no responde, cada tenant falla por separado (se registra sin datos personales) y se reintenta despues", async () => {
    const payment = await lostWebhookForA();
    w.provider.unavailable = true;
    const down = await run();
    expect(down.tenantErrors).toBe(2);
    expect(await w.tenantStatus("a")).toBe("past_due");
    const logs = await w.q<{ errorType: string; message: string; tenantId: string | null }>(
      `SELECT "errorType","message","tenantId" FROM "ErrorLog" WHERE "errorType" = 'BillingReconcileFailed'`,
    );
    expect(logs.map((log) => log.tenantId).sort()).toEqual([w.tenantId.a, w.tenantId.b].sort());
    for (const log of logs) expect(log.message).not.toContain(payment.providerPaymentId);
    w.provider.unavailable = false;
    expect((await run()).repaired).toBe(1);
    expect(await w.tenantStatus("a")).toBe("active");
  });

  it("un tenant purgado no se concilia; uno sin suscripcion se omite", async () => {
    await w.setTenantStatus("b", "purged");
    await w.q(`DELETE FROM "Payment" WHERE "tenantId" = $1`, [w.tenantId.a]);
    await w.q(`DELETE FROM "Subscription" WHERE "tenantId" = $1`, [w.tenantId.a]);
    // Sin suscripcion ni cobros dentro de la ventana (la conciliacion tambien mira los cobros pagados, D43 M5).
    await w.q(`DELETE FROM "Charge" WHERE "tenantId" = $1`, [w.tenantId.a]);
    const summary = await run();
    expect(summary.tenants).toBe(1);
    expect(summary.providerPayments).toBe(0);
    expect(w.provider.callsTo("searchPayments")).toEqual([]);
  });

  it("pide al proveedor solo las referencias de la suscripcion (sub:<id>) y de los cobros de la ventana (chg:<id>, tambien los pagados) de cada tenant, nunca el tenant", async () => {
    await run();
    const searches = w.provider.callsTo("searchPayments");
    expect(searches).toHaveLength(4);
    const refs = searches.map((call) =>
      call.method === "searchPayments" ? call.input.externalReference : "",
    );
    expect(refs.sort()).toEqual(
      [
        `sub:${w.h.seed.a.subscriptionId}`,
        `sub:${w.h.seed.b.subscriptionId}`,
        `chg:${w.h.seed.a.chargeId}`,
        `chg:${w.h.seed.b.chargeId}`,
      ].sort(),
    );
    for (const ref of refs) expect(ref).not.toMatch(new RegExp(`${w.tenantId.a}|${w.tenantId.b}`));
  });
});
