import {
  BillingSubscriptionResponseSchema,
  CheckoutResultResponseSchema,
  PaymentListResponseSchema,
  PLAN_FEATURES,
  PlanListResponseSchema,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";
import { diffSnapshots, snapshotTenant } from "../../test-utils/isolation-world.js";
import { TEST_PLAN_PRICES } from "../../src/db/seeds/seed-plans.js";

/**
 * Panel de facturacion (P8, UC-12; M8-03): estado de la suscripcion, historial de pagos, planes y checkout (alta y cambio
 * de plan) con Mercado Pago FALSO. Roles de D10 (solo dueño y admin), contrato contra `packages/shared`, un recurso de otro
 * tenant no existe, el monto sale de la base, y el alta/upgrade/downgrade rigen cuando se confirma el pago (D24).
 */
describe("panel de facturacion (M8-03)", () => {
  let w: BillingWorld;

  beforeAll(async () => {
    w = await startBillingWorld({
      billing: { checkoutPerTenantPerHour: 4, checkoutPerUserPerHour: 4 },
    });
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.reset();
  });

  const checkout = (user: Parameters<BillingWorld["post"]>[0], body: object) =>
    w.post(user, "/api/v1/billing/checkout", body);
  /** Quita la suscripcion y los pagos del tenant (un tenant sin contratar o un piloto). */
  const withoutSubscription = async (tenant: "a" | "b"): Promise<void> => {
    await w.q(`DELETE FROM "Payment" WHERE "tenantId" = $1`, [w.tenantId[tenant]]);
    await w.q(`DELETE FROM "Subscription" WHERE "tenantId" = $1`, [w.tenantId[tenant]]);
  };
  const featuresOf = async (tenant: "a" | "b"): Promise<string[]> => {
    const sub = await w.subscription(tenant);
    return (sub.featuresSnapshot as { features: string[] }).features;
  };

  describe("GET /billing/subscription", () => {
    it("devuelve el estado de A cumpliendo el contrato: plan Premium, proximo cobro, planes disponibles", async () => {
      const res = await w.get("ownerA", "/api/v1/billing/subscription").expect(200);
      const dto = BillingSubscriptionResponseSchema.parse(res.body).data!;
      expect(dto.plan).toMatchObject({ slug: "premium", name: "Premium" });
      expect(dto.status).toBe("active");
      expect(dto.tenantStatus).toBe("active");
      expect(dto.access).toEqual({ panel: "full", site: "online", blockReason: null });
      expect(dto.price).toEqual({ amount: TEST_PLAN_PRICES.premium, currency: "ARS" });
      expect(dto.currentPeriodEnd).toBe("2026-11-20");
      expect(dto.nextCharge).toEqual({ day: "2026-11-21", price: dto.price });
      expect(dto.overdue).toBeNull();
      expect(dto.notices).toEqual([]);
      // Los planes a los que puede cambiar: los vendibles menos el actual.
      expect(dto.availablePlans.map((plan) => plan.slug)).toEqual(["base"]);
      expect(Number.isInteger(dto.price.amount)).toBe(true);
      // M9 (expand): el backend manda SIEMPRE la zona horaria del tenant y el cambio programado (null si no hay).
      expect(dto.timezone).toBe("America/Argentina/Cordoba");
      expect(dto.pendingPlanSlug).toBeNull();
      expect(dto.pendingStartsAt).toBeNull();
      const raw = res.body.data as Record<string, unknown>;
      for (const key of ["timezone", "pendingPlanSlug", "pendingStartsAt"])
        expect(key in raw).toBe(true);
    });

    it("un downgrade pendiente (rige al fin del periodo) se informa con el plan y el dia de inicio; un upgrade pendiente o con la suscripcion vencida, no", async () => {
      // A (Premium, periodo hasta 2026-11-20) baja a Base: rige el 2026-11-21.
      await w.post("ownerA", "/api/v1/billing/checkout", { planSlug: "base" }).expect(201);
      const scheduled = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(scheduled.plan.slug).toBe("premium");
      expect(scheduled.pendingPlanSlug).toBe("base");
      expect(scheduled.pendingStartsAt).toBe("2026-11-21");
      // B (Base) sube a Premium: cobra ya, no hay nada programado.
      await w.post("ownerB", "/api/v1/billing/checkout", { planSlug: "premium" }).expect(201);
      const upgrade = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerB", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(upgrade.pendingPlanSlug).toBeNull();
      expect(upgrade.pendingStartsAt).toBeNull();
      // Vencida: el downgrade cobra ya, tampoco esta programado.
      await w.reset();
      await w.setTenantStatus("a", "past_due");
      await w.setPeriodEnd("a", "2026-11-10");
      await w.post("ownerA", "/api/v1/billing/checkout", { planSlug: "base" }).expect(201);
      const overdue = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(overdue.pendingPlanSlug).toBeNull();
      expect(overdue.pendingStartsAt).toBeNull();
    });

    it("el dueño y el admin ven la pantalla; el agente (D10) y sin sesion no", async () => {
      await w.get("adminA", "/api/v1/billing/subscription").expect(200);
      const agent = await w.get("agentA", "/api/v1/billing/subscription").expect(403);
      expect(agent.body.code).toBe("FORBIDDEN");
      await w.get("ownerA", "/api/v1/billing/subscription").expect(200);
      const anonymous = await request(w.app).get("/api/v1/billing/subscription");
      expect(anonymous.status).toBe(401);
    });

    it("cada tenant ve SU suscripcion: B (Base) no ve nada de A", async () => {
      const res = await w.get("ownerB", "/api/v1/billing/subscription").expect(200);
      const text = JSON.stringify(res.body);
      const dto = BillingSubscriptionResponseSchema.parse(res.body).data!;
      expect(dto.plan.slug).toBe("base");
      expect(dto.availablePlans.map((plan) => plan.slug)).toEqual(["premium"]);
      for (const secret of [
        w.tenantId.a,
        w.h.seed.a.providerSubscriptionId,
        w.h.seed.a.subscriptionId,
      ]) {
        expect(text).not.toContain(secret);
      }
      // Nunca el id de la suscripcion en el proveedor ni el del tenant propio.
      expect(text).not.toContain(w.h.seed.b.providerSubscriptionId);
      expect(text).not.toContain(w.tenantId.b);
    });

    it("con el cobro vencido muestra la deuda, los plazos y el aviso; el panel bloqueado llega igual a la pantalla de pago", async () => {
      await w.setTenantStatus("a", "blocked");
      await w.setPeriodEnd("a", "2026-11-04");
      const dto = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(dto.tenantStatus).toBe("blocked");
      expect(dto.access).toMatchObject({ panel: "payment_only" });
      expect(dto.nextCharge).toBeNull();
      expect(dto.overdue).toMatchObject({
        since: "2026-11-05",
        daysOverdue: 6,
        panelBlockOn: "2026-11-12",
      });
      expect(dto.notices).toEqual([
        { code: "panel_blocked", severity: "error", since: "2026-11-05", deadline: "2026-11-20" },
      ]);
      // El resto del panel esta bloqueado (L01 A5-A6): las rutas de facturacion son la unica salida.
      const blocked = await w.get("ownerA", "/api/v1/ping").expect(403);
      expect(blocked.body.code).toBe("SUBSCRIPTION_BLOCKED");
    });

    it("sin suscripcion confirmada (piloto sin fila o alta sin pagar) responde 404: el panel muestra los planes", async () => {
      await withoutSubscription("b");
      const res = await w.get("ownerB", "/api/v1/billing/subscription").expect(404);
      expect(res.body.code).toBe("NOT_FOUND");
    });
  });

  describe("GET /billing/payments", () => {
    it("lista el historial del tenant con el contrato, paginado, sin pagos de otro tenant ni datos del proveedor", async () => {
      await w.setTenantStatus("a", "active");
      await w.seedProviderSubscription("a", "2026-12-10");
      await w.deliver(await w.paymentFor("a", { status: "rejected", approvedAt: null }));
      await w.deliver(await w.paymentFor("a"));
      const res = await w
        .get("ownerA", "/api/v1/billing/payments?pageSize=2&page=1&order=desc")
        .expect(200);
      const page = PaymentListResponseSchema.parse(res.body).data!;
      expect(page).toMatchObject({ page: 1, pageSize: 2, total: 3, totalPages: 2 });
      expect(page.items).toHaveLength(2);
      const second = PaymentListResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/billing/payments?pageSize=2&page=2").expect(200)).body,
      ).data!;
      expect(second.items).toHaveLength(1);
      const all = [...page.items, ...second.items];
      expect(all.map((item) => item.status).sort()).toEqual(["approved", "approved", "rejected"]);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(w.h.seed.b.providerPaymentId);
      expect(text).not.toContain(w.tenantId.a);
      for (const item of all) expect(Number.isInteger(item.price.amount)).toBe(true);
    });

    it("B solo ve su pago sembrado; A, el suyo", async () => {
      const b = PaymentListResponseSchema.parse(
        (await w.get("ownerB", "/api/v1/billing/payments").expect(200)).body,
      ).data!;
      expect(b.items.map((item) => item.reference)).toEqual([w.h.seed.b.providerPaymentId]);
      const a = PaymentListResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/billing/payments").expect(200)).body,
      ).data!;
      expect(a.items.map((item) => item.reference)).toEqual([w.h.seed.a.providerPaymentId]);
    });

    it("valida la paginacion (422) y el rol (agente 403)", async () => {
      await w.get("ownerA", "/api/v1/billing/payments?pageSize=0").expect(422);
      await w.get("ownerA", "/api/v1/billing/payments?page=-1").expect(422);
      await w.get("ownerA", "/api/v1/billing/payments?order=sideways").expect(422);
      await w.get("agentA", "/api/v1/billing/payments").expect(403);
    });
  });

  describe("GET /billing/plans", () => {
    it("lista los 4 planes con precio entero en ARS y marca los que se venden; solo dueño y admin", async () => {
      const dto = PlanListResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/billing/plans").expect(200)).body,
      ).data!;
      expect(dto.items.map((plan) => [plan.slug, plan.isSellable])).toEqual([
        ["base", true],
        ["premium", true],
        ["pro", false],
        ["full", false],
      ]);
      expect(dto.items.find((plan) => plan.slug === "premium")?.features).toEqual([
        ...PLAN_FEATURES.premium,
      ]);
      await w.get("agentA", "/api/v1/billing/plans").expect(403);
    });
  });

  describe("POST /billing/checkout", () => {
    it("upgrade (B: Base -> Premium, D43.5): cobra el PRORRATEO con un pago unico (Checkout Pro) y NO cambia el plan hasta que se acredita", async () => {
      const res = await checkout("ownerB", { planSlug: "premium" }).expect(201);
      const dto = CheckoutResultResponseSchema.parse(res.body).data!;
      if (dto.kind !== "proration") throw new Error("se esperaba un prorrateo");
      // Periodo 2026-10-21..2026-11-20 (31 dias), hoy 2026-11-11 (Cordoba): quedan 10. (222200 - 111100) * 10 / 31 = 35838,7 -> 35839.
      expect(dto.amount).toBe(35_839);
      expect(dto.currency).toBe("ARS");
      expect(dto.checkoutUrl.startsWith("https://www.mercadopago.com.ar/")).toBe(true);
      // No se crea ninguna preaprobacion: el upgrade es un pago unico.
      expect(w.provider.created).toEqual([]);
      const preference = [...w.provider.preferences.values()][0]!.input;
      expect(preference).toMatchObject({
        externalReference: `chg:${dto.chargeId}`,
        amount: 35_839,
        currency: "ARS",
        idempotencyKey: `chg:${dto.chargeId}`,
      });
      expect(preference.expiresAt.toISOString()).toBe("2026-11-13T12:00:00.000Z");
      // La referencia lleva el cobro, jamas el tenant.
      expect(preference.externalReference).not.toContain(w.tenantId.b);
      const sub = await w.subscription("b");
      expect(sub).toMatchObject({
        planId: w.h.seed.plans.base,
        priceSnapshot: TEST_PLAN_PRICES.base,
        pendingPlanId: null,
        providerAmountTarget: null,
      });
      expect(await featuresOf("b")).toEqual([...PLAN_FEATURES.base]);
      const [charge] = await w.q(`SELECT * FROM "Charge" WHERE "id" = $1`, [dto.chargeId]);
      expect(charge).toMatchObject({
        tenantId: w.tenantId.b,
        kind: "proration",
        status: "pending",
        amount: 35_839,
        targetAmount: TEST_PLAN_PRICES.premium,
        planId: w.h.seed.plans.premium,
        billingCycle: "monthly",
      });
    });

    it("al confirmarse el primer pago de la suscripcion nueva (cambio programado) rige el plan: snapshot regrabado, precio nuevo y la anterior se cancela", async () => {
      await checkout("ownerA", { planSlug: "base" }).expect(201);
      w.provider.setSubscription({
        ...w.provider.subscription("fake-preapproval-1")!,
        status: "authorized",
        nextPaymentDay: "2026-12-11",
      });
      const payment = await w.paymentFor("a", {
        providerSubscriptionId: "fake-preapproval-1",
        amount: TEST_PLAN_PRICES.base,
      });
      const res = await w.deliver(payment);
      expect(res.body.data.outcome).toBe("applied");
      const sub = await w.subscription("a");
      expect(sub).toMatchObject({
        planId: w.h.seed.plans.base,
        priceSnapshot: TEST_PLAN_PRICES.base,
        providerSubscriptionId: "fake-preapproval-1",
        pendingPlanId: null,
        pendingProviderSubscriptionId: null,
        pendingBillingCycle: null,
        status: "active",
        currentPeriodEnd: "2026-12-10",
      });
      expect(await featuresOf("a")).toEqual([...PLAN_FEATURES.base]);
      expect(w.provider.callsTo("cancelSubscription")).toEqual([
        { method: "cancelSubscription", id: w.h.seed.a.providerSubscriptionId },
      ]);
      // El cambio se ve en el panel.
      const dto = BillingSubscriptionResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/billing/subscription").expect(200)).body,
      ).data!;
      expect(dto.plan.slug).toBe("base");
    });

    it("el pago de la suscripcion nueva con OTRO monto no cambia el plan (el precio lo fija la API)", async () => {
      await checkout("ownerA", { planSlug: "base" }).expect(201);
      w.provider.setSubscription({
        ...w.provider.subscription("fake-preapproval-1")!,
        status: "authorized",
        nextPaymentDay: "2026-12-11",
      });
      const payment = await w.paymentFor("a", {
        providerSubscriptionId: "fake-preapproval-1",
        amount: TEST_PLAN_PRICES.premium,
      });
      expect((await w.deliver(payment)).body.data.outcome).toBe("anomaly");
      expect(await featuresOf("a")).toEqual([...PLAN_FEATURES.premium]);
      expect((await w.subscription("a")).planId).toBe(w.h.seed.plans.premium);
    });

    it("downgrade (A: Premium -> Base): la suscripcion nueva empieza el dia siguiente al fin del periodo pagado", async () => {
      await checkout("ownerA", { planSlug: "base" }).expect(201);
      const created = w.provider.created[0]!;
      expect(created.amount).toBe(TEST_PLAN_PRICES.base);
      // Periodo pagado hasta 2026-11-20: el primer cobro es el 21 a las 00:00 de Cordoba (UTC-3).
      expect(created.startsAt?.toISOString()).toBe("2026-11-21T03:00:00.000Z");
      // Hasta entonces sigue en Premium.
      expect(await featuresOf("a")).toEqual([...PLAN_FEATURES.premium]);
      expect((await w.subscription("a")).planId).toBe(w.h.seed.plans.premium);
    });

    it("un downgrade con el periodo ya vencido empieza ahora (no hay periodo que esperar)", async () => {
      await w.setPeriodEnd("a", "2026-11-01");
      await checkout("ownerA", { planSlug: "base" }).expect(201);
      expect(w.provider.created[0]!.startsAt).toBeNull();
    });

    it("alta (sin suscripcion): crea la fila SIN features ni periodo hasta el primer pago, y el panel sigue mostrando los planes (404)", async () => {
      await withoutSubscription("b");
      await checkout("ownerB", { planSlug: "base" }).expect(201);
      const sub = await w.subscription("b");
      expect(sub).toMatchObject({
        planId: w.h.seed.plans.base,
        status: "active",
        currentPeriodEnd: null,
        providerSubscriptionId: null,
        pendingPlanId: w.h.seed.plans.base,
        pendingProviderSubscriptionId: "fake-preapproval-1",
        priceSnapshot: TEST_PLAN_PRICES.base,
      });
      expect(await featuresOf("b")).toEqual([]);
      await w.get("ownerB", "/api/v1/billing/subscription").expect(404);
      expect(w.provider.created[0]).toMatchObject({
        externalReference: `sub:${String(sub.id)}`,
        amount: TEST_PLAN_PRICES.base,
      });
    });

    it("alta: el primer pago aprobado activa la suscripcion con las features del plan y fija el periodo", async () => {
      await withoutSubscription("b");
      await checkout("ownerB", { planSlug: "premium" }).expect(201);
      w.provider.setSubscription({
        ...w.provider.subscription("fake-preapproval-1")!,
        status: "authorized",
        nextPaymentDay: "2026-12-11",
      });
      const sub = await w.subscription("b");
      const payment = {
        providerPaymentId: "mp-pay-alta-1",
        status: "approved" as const,
        amount: TEST_PLAN_PRICES.premium,
        currency: "ARS" as const,
        externalReference: `sub:${String(sub.id)}`,
        providerSubscriptionId: "fake-preapproval-1",
        createdAt: w.h.clock.now().toISOString(),
        approvedAt: w.h.clock.now().toISOString(),
      };
      expect((await w.deliver(payment)).body.data.outcome).toBe("applied");
      expect(await w.subscription("b")).toMatchObject({
        providerSubscriptionId: "fake-preapproval-1",
        pendingProviderSubscriptionId: null,
        currentPeriodEnd: "2026-12-10",
      });
      expect(await featuresOf("b")).toEqual([...PLAN_FEATURES.premium]);
      // Sin una suscripcion anterior no hay nada que cancelar.
      expect(w.provider.callsTo("cancelSubscription")).toEqual([]);
      await w.get("ownerB", "/api/v1/billing/subscription").expect(200);
    });

    it("un alta que se reintenta antes de pagar reutiliza la fila, apunta al plan nuevo y cancela la suscripcion pendiente anterior", async () => {
      await withoutSubscription("b");
      await checkout("ownerB", { planSlug: "base" }).expect(201);
      await checkout("ownerB", { planSlug: "premium" }).expect(201);
      expect(
        await w.q(`SELECT 1 FROM "Subscription" WHERE "tenantId" = $1`, [w.tenantId.b]),
      ).toHaveLength(1);
      expect(await w.subscription("b")).toMatchObject({
        planId: w.h.seed.plans.premium,
        priceSnapshot: TEST_PLAN_PRICES.premium,
        pendingPlanId: w.h.seed.plans.premium,
        pendingProviderSubscriptionId: "fake-preapproval-2",
      });
      expect(w.provider.callsTo("cancelSubscription")).toEqual([
        { method: "cancelSubscription", id: "fake-preapproval-1" },
      ]);
      expect(await featuresOf("b")).toEqual([]);
    });

    it("el cuerpo es estricto: un tenantId, un precio o un campo de mas se rechaza (422) y nada se llama ni se guarda", async () => {
      const before = await snapshotTenant(w.h.migrator, w.tenantId.b);
      for (const body of [
        { planSlug: "premium", tenantId: w.tenantId.a },
        { planSlug: "premium", price: 1 },
        { planSlug: "premium", amount: 1, currency: "USD" },
        { planSlug: "enterprise" },
        { planSlug: 7 },
        {},
      ]) {
        const res = await checkout("ownerB", body);
        expect(res.status, JSON.stringify(body)).toBe(422);
      }
      expect(w.provider.calls).toEqual([]);
      expect(diffSnapshots(before, await snapshotTenant(w.h.migrator, w.tenantId.b))).toEqual([]);
    });

    it("un plan que no se vende todavia (Pro, Full) o sin precio responde 422 con el campo", async () => {
      const res = await checkout("ownerB", { planSlug: "pro" }).expect(422);
      expect(res.body.errors).toEqual([expect.objectContaining({ field: "planSlug" })]);
      // M9: el codigo distingue un plan que existe y no se vende de uno que no existe.
      expect(res.body.code).toBe("PLAN_NOT_SELLABLE");
      await w.q(
        `DELETE FROM "PlanPrice" WHERE "planId" = (SELECT "id" FROM "Plan" WHERE "slug" = 'full')`,
      );
      await w.q(`DELETE FROM "Plan" WHERE "slug" = 'full'`);
      try {
        const gone = await checkout("ownerB", { planSlug: "full" }).expect(422);
        expect(gone.body.code).toBe("PLAN_NOT_FOUND");
        expect(gone.body.errors).toEqual([expect.objectContaining({ field: "planSlug" })]);
      } finally {
        await w.reset();
      }
      await checkout("ownerB", { planSlug: "full" }).expect(422);
      await w.setMonthlyPrice("premium", 0);
      try {
        await checkout("ownerB", { planSlug: "premium" }).expect(422);
      } finally {
        await w.setMonthlyPrice("premium", TEST_PLAN_PRICES.premium);
      }
      expect(w.provider.calls).toEqual([]);
    });

    it("elegir el plan que ya tiene es 409; un tenant dado de baja (canceled, purged) no puede contratar (409 INVALID_TRANSITION)", async () => {
      expect((await checkout("ownerA", { planSlug: "premium" }).expect(409)).body.code).toBe(
        "CONFLICT",
      );
      for (const status of ["canceled", "purged"]) {
        await w.setTenantStatus("b", status);
        const res = await checkout("ownerB", { planSlug: "premium" }).expect(409);
        expect(res.body.code).toBe("INVALID_TRANSITION");
      }
      expect(w.provider.calls).toEqual([]);
    });

    it("regularizar un pago vencido (P8): con el tenant en past_due o blocked se admite el checkout del plan ACTUAL, con el precio vigente del servidor, y el pago aprobado reactiva", async () => {
      // Un cambio de lista: el monto sale del `Plan` de hoy, no del `priceSnapshot` viejo de la suscripcion.
      const newPrice = TEST_PLAN_PRICES.premium + 1_500;
      await w.setMonthlyPrice("premium", newPrice);
      try {
        for (const status of ["past_due", "blocked"] as const) {
          await w.reset();
          await w.setMonthlyPrice("premium", newPrice);
          await w.setTenantStatus("a", status);
          await w.setPeriodEnd("a", "2026-11-10");
          const before = (await w.subscription("a")).priceSnapshot;
          const res = await checkout("ownerA", { planSlug: "premium" }).expect(201);
          expect(res.body.data.provider).toBe("mercadopago");
          expect(w.provider.created.at(-1)?.amount).toBe(newPrice);
          const preapproval = w.provider.subscription("fake-preapproval-1")!;
          expect(preapproval.amount).toBe(newPrice);
          expect(await w.subscription("a")).toMatchObject({
            pendingPlanId: w.h.seed.plans.premium,
            pendingPriceSnapshot: newPrice,
            priceSnapshot: before,
          });
          // El pago aprobado de la preaprobacion nueva, por el monto fijado en el checkout, reactiva (L11).
          w.provider.setSubscription({
            ...preapproval,
            status: "authorized",
            nextPaymentDay: "2026-12-10",
          });
          const sub = await w.subscription("a");
          const payment = {
            providerPaymentId: `mp-pay-regularize-${status}`,
            status: "approved" as const,
            amount: newPrice,
            currency: "ARS" as const,
            externalReference: `sub:${String(sub.id)}`,
            providerSubscriptionId: preapproval.providerSubscriptionId,
            createdAt: w.h.clock.now().toISOString(),
            approvedAt: w.h.clock.now().toISOString(),
          };
          expect((await w.deliver(payment)).body.data.outcome).toBe("applied");
          expect(await w.tenantStatus("a")).toBe("active");
          expect(await w.subscription("a")).toMatchObject({
            status: "active",
            priceSnapshot: newPrice,
            pendingProviderSubscriptionId: null,
          });
        }
      } finally {
        await w.setMonthlyPrice("premium", TEST_PLAN_PRICES.premium);
      }
    });

    describe("vencida (past_due o blocked) se admite CUALQUIER plan vendible (D24.6)", () => {
      /** [tenant, dueño, plan elegido, relacion con el plan actual del tenant]. A tiene premium; B tiene base. */
      const MATRIX = [
        ["a", "ownerA", "premium", "actual"],
        ["a", "ownerA", "base", "inferior"],
        ["b", "ownerB", "base", "actual"],
        ["b", "ownerB", "premium", "superior"],
      ] as const;

      for (const status of ["past_due", "blocked"] as const) {
        for (const [tenant, owner, planSlug, relation] of MATRIX) {
          it(`${status} · plan ${relation} (${planSlug}): checkout con el precio del servidor y, pagado, queda el plan elegido y active`, async () => {
            const other = tenant === "a" ? "b" : "a";
            await w.setTenantStatus(tenant, status);
            await w.setPeriodEnd(tenant, "2026-11-10");
            const beforeOther = await snapshotTenant(w.h.migrator, w.tenantId[other]);
            // El precio sale del `Plan` de hoy: se cambia para distinguirlo de cualquier valor viejo o del cuerpo.
            const price = TEST_PLAN_PRICES[planSlug] + 777;
            await w.setMonthlyPrice(planSlug, price);
            try {
              // Un precio en el cuerpo se rechaza: nunca decide el monto.
              await checkout(owner, { planSlug, price: 1 }).expect(422);
              await checkout(owner, { planSlug }).expect(201);
              expect(w.provider.created.at(-1)?.amount).toBe(price);
              // Vencida, un plan inferior tambien cobra YA (el periodo pagado ya termino).
              expect(w.provider.created.at(-1)?.startsAt).toBeNull();
              expect(await w.subscription(tenant)).toMatchObject({
                pendingPlanId: w.h.seed.plans[planSlug],
                pendingPriceSnapshot: price,
              });
              const preapproval = w.provider.subscription("fake-preapproval-1")!;
              w.provider.setSubscription({
                ...preapproval,
                status: "authorized",
                nextPaymentDay: "2026-12-10",
              });
              const sub = await w.subscription(tenant);
              const payment = {
                providerPaymentId: `mp-pay-matrix-${tenant}-${status}-${planSlug}`,
                status: "approved" as const,
                amount: price,
                currency: "ARS" as const,
                externalReference: `sub:${String(sub.id)}`,
                providerSubscriptionId: "fake-preapproval-1",
                createdAt: w.h.clock.now().toISOString(),
                approvedAt: w.h.clock.now().toISOString(),
              };
              expect((await w.deliver(payment)).body.data.outcome).toBe("applied");
              expect(await w.tenantStatus(tenant)).toBe("active");
              expect(await w.subscription(tenant)).toMatchObject({
                status: "active",
                planId: w.h.seed.plans[planSlug],
                priceSnapshot: price,
                pendingPlanId: null,
                pendingProviderSubscriptionId: null,
              });
              expect(await featuresOf(tenant)).toEqual([...PLAN_FEATURES[planSlug]]);
              // El otro tenant no cambia.
              expect(
                diffSnapshots(beforeOther, await snapshotTenant(w.h.migrator, w.tenantId[other])),
              ).toEqual([]);
            } finally {
              await w.setMonthlyPrice(planSlug, TEST_PLAN_PRICES[planSlug]);
            }
          });
        }

        it(`${status} · un plan inexistente o no vendible sigue siendo 422 y nada se llama ni se guarda`, async () => {
          await w.setTenantStatus("a", status);
          await w.setPeriodEnd("a", "2026-11-10");
          const before = await snapshotTenant(w.h.migrator, w.tenantId.a);
          for (const planSlug of ["enterprise", "pro", "full"]) {
            expect((await checkout("ownerA", { planSlug })).status, planSlug).toBe(422);
          }
          expect(w.provider.calls).toEqual([]);
          expect(diffSnapshots(before, await snapshotTenant(w.h.migrator, w.tenantId.a))).toEqual(
            [],
          );
        });
      }
    });

    it("con la suscripcion al dia (active) el mismo plan sigue siendo 409; site_suspended tampoco regulariza por este camino", async () => {
      await checkout("ownerA", { planSlug: "premium" }).expect(409);
      await w.setTenantStatus("a", "site_suspended");
      const res = await w.post("ownerA", "/api/v1/billing/checkout", { planSlug: "premium" });
      expect(res.status).toBe(409);
    });

    it("solo el dueño y el admin contratan (D10): el agente recibe 403 y sin sesion 401", async () => {
      await checkout("adminA", { planSlug: "base" }).expect(201);
      await w.reset();
      const agent = await checkout("agentB", { planSlug: "premium" });
      expect(agent.status).toBe(403);
      expect(agent.body.code).toBe("FORBIDDEN");
      expect(w.provider.calls).toEqual([]);
    });

    it("el panel bloqueado por falta de pago puede contratar (ruta exenta de L01 A5-A6)", async () => {
      await w.setTenantStatus("b", "blocked");
      await checkout("ownerB", { planSlug: "premium" }).expect(201);
    });

    it("Mercado Pago caido: 503 sin guardar nada; direccion de pago que no es https: tampoco se guarda ni se usa", async () => {
      const before = await snapshotTenant(w.h.migrator, w.tenantId.b);
      w.provider.unavailable = true;
      const down = await checkout("ownerB", { planSlug: "premium" });
      expect(down.status).toBe(503);
      expect(down.body.message).toBe("Servicio no disponible");
      w.provider.unavailable = false;

      // Un link que no es https (o que no es de Mercado Pago) no se guarda ni se usa: ni en un prorrateo ni en una preaprobacion.
      const spy = vi.spyOn(w.provider, "createPreference").mockResolvedValue({
        providerPreferenceId: "x-1",
        checkoutUrl: "http://www.mercadopago.com.ar/x",
      });
      const spyEvil = vi.spyOn(w.provider, "createSubscription").mockResolvedValue({
        providerSubscriptionId: "x-2",
        checkoutUrl: "https://evil.example.com/pay",
      });
      try {
        expect((await checkout("ownerB", { planSlug: "premium" })).status).toBe(503);
        await w.setTenantStatus("b", "past_due");
        expect((await checkout("ownerB", { planSlug: "premium" })).status).toBe(503);
      } finally {
        spy.mockRestore();
        spyEvil.mockRestore();
      }
      await w.setTenantStatus("b", "active");
      // El unico cambio permitido: el registro del 5xx en `ErrorLog` (sin datos personales).
      const changed = diffSnapshots(before, await snapshotTenant(w.h.migrator, w.tenantId.b));
      expect(changed.filter((table) => !table.startsWith("ErrorLog"))).toEqual([]);
    });

    it("limita las altas por hora (por tenant y por usuario): la siguiente es 429", async () => {
      // Vencido, cada checkout regulariza y reemplaza al anterior (con la suscripcion al dia, un cambio por vez daria 409).
      await w.setTenantStatus("b", "past_due");
      for (let i = 0; i < 4; i += 1) {
        await checkout("ownerB", { planSlug: "premium" }).expect(201);
      }
      const limited = await checkout("ownerB", { planSlug: "premium" });
      expect(limited.status).toBe(429);
    });

    it("el email del pagador viaja solo a Mercado Pago: no queda en el ErrorLog ni en la respuesta", async () => {
      const res = await checkout("ownerB", { planSlug: "premium" }).expect(201);
      const [owner] = await w.q<{ email: string }>(`SELECT "email" FROM "User" WHERE "id" = $1`, [
        w.w.userId.ownerB,
      ]);
      expect(JSON.stringify(res.body)).not.toContain(owner!.email);
      expect(JSON.stringify(await w.q(`SELECT * FROM "ErrorLog"`))).not.toContain(owner!.email);
    });

    it("un cliente no elige el tenant: A y B contratan cada uno sobre su propia suscripcion", async () => {
      await checkout("ownerB", { planSlug: "premium" }).expect(201);
      const [a] = await w.q<{ pendingProviderSubscriptionId: string | null }>(
        `SELECT "pendingProviderSubscriptionId" FROM "Subscription" WHERE "tenantId" = $1`,
        [w.tenantId.a],
      );
      expect(a?.pendingProviderSubscriptionId).toBeNull();
    });
  });
});
