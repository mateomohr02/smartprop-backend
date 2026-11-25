import {
  BillingOverviewResponseSchema,
  PLAN_FEATURES,
  BillingSubscriptionResponseSchema,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import { diffSnapshots, snapshotTenant } from "../../test-utils/isolation-world.js";

/**
 * D45: `GET /billing/overview`. Una inmobiliaria BONIFICADA (`active` sin suscripcion confirmada con Mercado Pago) ve
 * «sin cargo» en P8. Postgres real con RLS: el estado sale SOLO del tenant de la sesion; el 404 de `GET /billing/subscription`
 * y las reglas de las rutas de cobro no cambian.
 */
describe("GET /billing/overview (D45)", () => {
  let w: BillingWorld;

  beforeAll(async () => {
    w = await startBillingWorld();
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.reset();
    await w.signInRoot();
  });

  /** Pone la marca de bonificada por la ruta REAL del backoffice (D45.1): solo la pone el superadmin. */
  const complimentaryUrl = (tenant: "a" | "b") =>
    `/api/v1/admin/tenants/${w.tenantId[tenant]}/complimentary`;
  const adminPut = (url: string, body: object) =>
    request(w.app)
      .put(url)
      .set({ Authorization: `Bearer ${w.root}` })
      .send(body);
  const adminDelete = (url: string) =>
    request(w.app)
      .delete(url)
      .set({ Authorization: `Bearer ${w.root}` });
  const mark = async (tenant: "a" | "b", reason = "Demo de SmartBusiness"): Promise<void> => {
    await adminPut(complimentaryUrl(tenant), { reason }).expect(200);
  };

  const overview = async (user: Parameters<BillingWorld["get"]>[0]) =>
    BillingOverviewResponseSchema.parse(
      (await w.get(user, "/api/v1/billing/overview").expect(200)).body,
    ).data!;
  const withoutSubscription = async (tenant: "a" | "b"): Promise<void> => {
    await w.q(`DELETE FROM "Payment" WHERE "tenantId" = $1`, [w.tenantId[tenant]]);
    await w.q(`DELETE FROM "Subscription" WHERE "tenantId" = $1`, [w.tenantId[tenant]]);
  };
  const cancelPending = (user: Parameters<BillingWorld["get"]>[0]) =>
    request(w.app).delete("/api/v1/billing/pending-change").set(w.w.as(user));
  const unconfirmedSubscription = (tenant: "a" | "b") =>
    w.q(`UPDATE "Subscription" SET "providerSubscriptionId" = NULL WHERE "tenantId" = $1`, [
      w.tenantId[tenant],
    ]);

  it("active con suscripcion confirmada: no bonificada, sin plan (todo sigue como hoy)", async () => {
    expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
    BillingSubscriptionResponseSchema.parse(
      (await w.get("ownerA", "/api/v1/billing/subscription").expect(200)).body,
    );
  });

  it("SIN la marca: active sin suscripcion (el cliente nuevo de L11, antes de contratar) NO es bonificada", async () => {
    await withoutSubscription("b");
    expect(await overview("ownerB")).toEqual({ complimentary: false, plan: null });
    // Ni siquiera con una Subscription sin id del proveedor: sin marca, nunca.
    await unconfirmedSubscription("a");
    expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
    await w.get("ownerB", "/api/v1/billing/subscription").expect(404);
  });

  it("CON la marca y todo lo demas en orden: bonificada; al quitarla, deja de serlo", async () => {
    await withoutSubscription("b");
    await mark("b");
    expect(await overview("ownerB")).toEqual({ complimentary: true, plan: null });
    await adminDelete(complimentaryUrl("b")).expect(200);
    expect(await overview("ownerB")).toEqual({ complimentary: false, plan: null });
  });

  it("active sin fila Subscription (con la marca): bonificada, sin plan; el 404 de /subscription no cambia", async () => {
    await withoutSubscription("b");
    await mark("b");
    expect(await overview("ownerB")).toEqual({ complimentary: true, plan: null });
    const res = await w.get("ownerB", "/api/v1/billing/subscription").expect(404);
    expect(res.body.code).toBe("NOT_FOUND");
  });

  it("active con Subscription sin providerSubscriptionId: bonificada, con el plan y sin montos ni ids del proveedor", async () => {
    await unconfirmedSubscription("a");
    await mark("a");
    const res = await w.get("ownerA", "/api/v1/billing/overview").expect(200);
    expect(BillingOverviewResponseSchema.parse(res.body).data).toEqual({
      complimentary: true,
      plan: { slug: "premium", name: "Premium" },
    });
    expect(Object.keys(res.body.data as object).sort()).toEqual(["complimentary", "plan"]);
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/price|amount|provider|currency/i);
    expect(text).not.toContain(w.tenantId.a);
    await w.get("ownerA", "/api/v1/billing/subscription").expect(404);
  });

  it("provisioning sin suscripcion: NO bonificada (sigue viendo «Contratar un plan»)", async () => {
    await withoutSubscription("b");
    await mark("b");
    await w.setTenantStatus("b", "provisioning");
    expect(await overview("ownerB")).toEqual({ complimentary: false, plan: null });
    await w.get("ownerB", "/api/v1/billing/subscription").expect(404);
  });

  it("past_due y blocked nunca son bonificada, aunque no haya suscripcion confirmada (ruta exenta del bloqueo)", async () => {
    await unconfirmedSubscription("a");
    await mark("a");
    for (const status of ["past_due", "blocked", "site_suspended", "canceled"]) {
      await w.setTenantStatus("a", status);
      expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
    }
  });

  it("active con un alta en curso (pendingProviderSubscriptionId, tras un checkout real): NO bonificada, y el plan elegido sin pagar no se muestra", async () => {
    await withoutSubscription("b");
    await mark("b");
    expect(await overview("ownerB")).toEqual({ complimentary: true, plan: null });
    await w.post("ownerB", "/api/v1/billing/checkout", { planSlug: "premium" }).expect(201);
    const sub = await w.subscription("b");
    expect(sub.providerSubscriptionId).toBeNull();
    expect(sub.pendingProviderSubscriptionId).not.toBeNull();
    const res = await w.get("ownerB", "/api/v1/billing/overview").expect(200);
    expect(res.body.data).toEqual({ complimentary: false, plan: null });
    expect(JSON.stringify(res.body)).not.toMatch(/premium/i);
    await w.get("ownerB", "/api/v1/billing/subscription").expect(404);
  });

  it("una bonificada con Subscription que contrata un cambio (checkout real) deja de serlo mientras hay algo pendiente", async () => {
    await unconfirmedSubscription("a");
    await mark("a");
    expect((await overview("ownerA")).complimentary).toBe(true);
    await w.post("ownerA", "/api/v1/billing/checkout", { planSlug: "base" }).expect(201);
    expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
  });

  it("active con pendingPlanId y su preaprobacion pendiente (el par es inseparable en la base): NO bonificada", async () => {
    await unconfirmedSubscription("a");
    await mark("a");
    await w.q(
      `UPDATE "Subscription" SET "pendingPlanId" = "planId", "pendingPriceSnapshot" = "priceSnapshot", "pendingProviderSubscriptionId" = $2 WHERE "tenantId" = $1`,
      [w.tenantId.a, "mp-pending-d45-1"],
    );
    expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
  });

  it("tenant canceled con la suscripcion cancelada y sin id del proveedor: NO bonificada", async () => {
    await unconfirmedSubscription("a");
    await mark("a");
    await w.q(`UPDATE "Subscription" SET "status" = 'canceled' WHERE "tenantId" = $1`, [
      w.tenantId.a,
    ]);
    await w.setTenantStatus("a", "canceled");
    expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
  });

  it("tenant past_due con providerSubscriptionId presente: NO bonificada (tiene suscripcion confirmada)", async () => {
    const confirmed = (await w.subscription("a")).providerSubscriptionId;
    expect(confirmed).not.toBeNull();
    // La marca no se puede poner sobre una suscripcion confirmada (409): se marca antes y se confirma despues.
    await unconfirmedSubscription("a");
    await mark("a");
    await w.q(`UPDATE "Subscription" SET "providerSubscriptionId" = $2 WHERE "tenantId" = $1`, [
      w.tenantId.a,
      confirmed,
    ]);
    await w.setTenantStatus("a", "past_due");
    expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
  });

  it("checkout y luego cancelar lo pendiente (DELETE /billing/pending-change): vuelve a ser bonificada (fija D45)", async () => {
    // Sin Subscription: el checkout crea el alta pendiente; al cancelarla, vuelve a no haber contratacion en curso.
    await withoutSubscription("b");
    await mark("b");
    await w.post("ownerB", "/api/v1/billing/checkout", { planSlug: "premium" }).expect(201);
    expect((await overview("ownerB")).complimentary).toBe(false);
    await cancelPending("ownerB").expect(200);
    expect((await overview("ownerB")).complimentary).toBe(true);
    expect((await w.subscription("b")).providerSubscriptionId).toBeNull();
    // Una alta cancelada deja la fila con el plan elegido pero SIN features: nunca se pago, asi que no se muestra (D45).
    expect(await overview("ownerB")).toEqual({ complimentary: true, plan: null });
    // Con una Subscription sin id del proveedor (piloto): lo mismo.
    await unconfirmedSubscription("a");
    await mark("a");
    await w.post("ownerA", "/api/v1/billing/checkout", { planSlug: "base" }).expect(201);
    expect((await overview("ownerA")).complimentary).toBe(false);
    await cancelPending("ownerA").expect(200);
    expect(await overview("ownerA")).toEqual({
      complimentary: true,
      plan: { slug: "premium", name: "Premium" },
    });
  });

  it("un cobro pendiente (link de la configuracion que genero el superadmin) hace que P8 no lo esconda: NO bonificada", async () => {
    await withoutSubscription("b");
    await mark("b");
    await w.q(`DELETE FROM "Charge" WHERE "tenantId" = $1`, [w.tenantId.b]);
    expect(await overview("ownerB")).toEqual({ complimentary: true, plan: null });
    await w
      .admin("post", `/api/v1/admin/tenants/${w.tenantId.b}/setup-charge`, {
        planId: w.h.seed.plans.base,
        variant: "list",
      })
      .expect(201);
    expect(await overview("ownerB")).toEqual({ complimentary: false, plan: null });
    await w.get("ownerB", "/api/v1/billing/subscription").expect(404);
    // El cobro pendiente es de B: A (bonificada, sin nada pendiente) no cambia.
    await unconfirmedSubscription("a");
    await mark("a");
    expect((await overview("ownerA")).complimentary).toBe(true);
  });

  describe("checkout sobre una bonificada con features (D45): no pierde el snapshot sin pagar", () => {
    const snapshotOf = async (tenant: "a" | "b") => (await w.subscription(tenant)).featuresSnapshot;

    it("checkout y cancelar dejan planId, precio y snapshot intactos; el pago aprobado graba el snapshot del plan pagado", async () => {
      await unconfirmedSubscription("a");
      const before = await w.subscription("a");
      expect((before.featuresSnapshot as { features: string[] }).features).toEqual([
        ...PLAN_FEATURES.premium,
      ]);

      await w.post("ownerA", "/api/v1/billing/checkout", { planSlug: "base" }).expect(201);
      const pending = await w.subscription("a");
      expect(pending).toMatchObject({
        planId: before.planId,
        priceSnapshot: before.priceSnapshot,
        billingCycle: before.billingCycle,
        providerSubscriptionId: null,
        pendingPlanId: w.h.seed.plans.base,
      });
      expect(await snapshotOf("a")).toEqual(before.featuresSnapshot);

      await cancelPending("ownerA").expect(200);
      expect(await snapshotOf("a")).toEqual(before.featuresSnapshot);
      expect(await w.subscription("a")).toMatchObject({ planId: before.planId });

      // De nuevo: ahora se paga. El snapshot pasa a ser el del plan PAGADO (Base), recien al confirmarse el pago.
      await w.post("ownerA", "/api/v1/billing/checkout", { planSlug: "base" }).expect(201);
      const again = await w.subscription("a");
      const pendingId = String(again.pendingProviderSubscriptionId);
      w.provider.setSubscription({
        ...w.provider.subscription(pendingId)!,
        status: "authorized",
        nextPaymentDay: "2026-12-11",
      });
      expect(await snapshotOf("a")).toEqual(before.featuresSnapshot);
      const payment = await w.paymentFor("a", {
        providerSubscriptionId: pendingId,
        amount: Number(again.pendingPriceSnapshot),
      });
      expect((await w.deliver(payment)).body.data.outcome).toBe("applied");
      const paid = await w.subscription("a");
      expect(paid).toMatchObject({
        planId: w.h.seed.plans.base,
        providerSubscriptionId: pendingId,
        pendingPlanId: null,
      });
      expect(paid.featuresSnapshot).toMatchObject({
        planSlug: "base",
        features: [...PLAN_FEATURES.base],
      });
      expect((await overview("ownerA")).complimentary).toBe(false);
    });

    /** Bonificada Premium que inicia un checkout de Base: devuelve la preaprobacion pendiente lista para cobrar. */
    const startBaseCheckout = async () => {
      await unconfirmedSubscription("a");
      await w.post("ownerA", "/api/v1/billing/checkout", { planSlug: "base" }).expect(201);
      const sub = await w.subscription("a");
      const pendingId = String(sub.pendingProviderSubscriptionId);
      w.provider.setSubscription({
        ...w.provider.subscription(pendingId)!,
        status: "authorized",
        nextPaymentDay: "2026-12-11",
      });
      return { sub, pendingId };
    };

    it("un pago con el monto de la fila (Premium) en vez del pendiente (Base): amount_mismatch, sin efectos", async () => {
      const { sub: before, pendingId } = await startBaseCheckout();
      expect(Number(before.pendingPriceSnapshot)).not.toBe(Number(before.priceSnapshot));
      const res = await w.deliver(
        await w.paymentFor("a", {
          providerSubscriptionId: pendingId,
          amount: Number(before.priceSnapshot),
        }),
      );
      expect(res.body.data.outcome).toBe("anomaly");
      expect(await w.subscription("a")).toEqual(before);
      expect((await w.subscription("a")).providerSubscriptionId).toBeNull();
      expect((await w.billingAlerts()).map((alert) => alert.errorType)).toEqual([
        "BillingAmountMismatch",
      ]);
    });

    it("la lista de precios cambia entre el checkout y el pago: vale el precio fijado en el checkout (pendingPriceSnapshot)", async () => {
      const { sub: before, pendingId } = await startBaseCheckout();
      const fixed = Number(before.pendingPriceSnapshot);
      await w.setMonthlyPrice("base", fixed + 5_000);
      // Con el precio NUEVO de la lista, el pago se retiene: el que rige es el que se fijo al iniciar el checkout.
      const wrong = await w.deliver(
        await w.paymentFor("a", { providerSubscriptionId: pendingId, amount: fixed + 5_000 }),
      );
      expect(wrong.body.data.outcome).toBe("anomaly");
      expect((await w.subscription("a")).providerSubscriptionId).toBeNull();
      // Con el fijado, se aplica y la fila queda con ese precio.
      const ok = await w.deliver(
        await w.paymentFor("a", { providerSubscriptionId: pendingId, amount: fixed }),
      );
      expect(ok.body.data.outcome).toBe("applied");
      expect(await w.subscription("a")).toMatchObject({
        providerSubscriptionId: pendingId,
        priceSnapshot: fixed,
        planId: w.h.seed.plans.base,
      });
    });

    it("el alta normal (sin fila previa) sigue igual: fila sin features hasta el primer pago, y un segundo intento la apunta al plan nuevo", async () => {
      await withoutSubscription("b");
      await w.post("ownerB", "/api/v1/billing/checkout", { planSlug: "base" }).expect(201);
      await w.post("ownerB", "/api/v1/billing/checkout", { planSlug: "premium" }).expect(201);
      const sub = await w.subscription("b");
      expect(sub).toMatchObject({
        planId: w.h.seed.plans.premium,
        pendingPlanId: w.h.seed.plans.premium,
      });
      expect((sub.featuresSnapshot as { features: string[] }).features).toEqual([]);
    });
  });

  it("alta de un tenant en provisioning: el primer pago confirma la suscripcion pero NO lo activa (solo el backoffice, L11)", async () => {
    await withoutSubscription("b");
    await w.setTenantStatus("b", "provisioning");
    await w.post("ownerB", "/api/v1/billing/checkout", { planSlug: "premium" }).expect(201);
    w.provider.setSubscription({
      ...w.provider.subscription("fake-preapproval-1")!,
      status: "authorized",
      nextPaymentDay: "2026-12-11",
    });
    const payment = await w.paymentFor("b", {
      providerSubscriptionId: "fake-preapproval-1",
    });
    expect((await w.deliver(payment)).body.data.outcome).toBe("applied");
    expect((await w.subscription("b")).providerSubscriptionId).toBe("fake-preapproval-1");
    expect(await w.tenantStatus("b")).toBe("provisioning");
    expect(await overview("ownerB")).toEqual({ complimentary: false, plan: null });
  });

  it("control efectivo: con contexto de tenant (sin superadmin) la base rechaza activar o cambiar Tenant.status (trigger 42501)", async () => {
    await w.setTenantStatus("a", "provisioning");
    const client = await w.h.pg.connect("app");
    try {
      for (const status of ["active", "past_due"]) {
        await inContext(client, { tenantId: w.tenantId.a }, (c) =>
          expectSqlState(
            c.query(`UPDATE "Tenant" SET "status" = $2 WHERE "id" = $1`, [w.tenantId.a, status]),
            "42501",
          ),
        );
      }
      // Tambien combinado con una columna que el tenant si puede editar, y sobre otro tenant (RLS: 0 filas).
      await inContext(client, { tenantId: w.tenantId.a }, (c) =>
        expectSqlState(
          c.query(`UPDATE "Tenant" SET "legalName" = 'x', "status" = 'active' WHERE "id" = $1`, [
            w.tenantId.a,
          ]),
          "42501",
        ),
      );
      await inContext(client, { tenantId: w.tenantId.a }, async (c) => {
        const other = await c.query(`UPDATE "Tenant" SET "status" = 'active' WHERE "id" = $1`, [
          w.tenantId.b,
        ]);
        expect(other.rowCount).toBe(0);
      });
    } finally {
      await client.end();
    }
    expect(await w.tenantStatus("a")).toBe("provisioning");
  });

  it("roles de D10: el dueño y el admin lo ven; el agente (403) y sin sesion (401) no", async () => {
    await w.get("adminA", "/api/v1/billing/overview").expect(200);
    const agent = await w.get("agentA", "/api/v1/billing/overview").expect(403);
    expect(agent.body.code).toBe("FORBIDDEN");
    await request(w.app).get("/api/v1/billing/overview").expect(401);
  });

  it("aislamiento: B no ve el estado de A y leerlo no cambia nada", async () => {
    // A bonificada con plan Premium; B con suscripcion confirmada.
    await unconfirmedSubscription("a");
    await mark("a");
    const beforeA = await snapshotTenant(w.h.migrator, w.tenantId.a);
    const beforeB = await snapshotTenant(w.h.migrator, w.tenantId.b);
    expect(await overview("ownerA")).toEqual({
      complimentary: true,
      plan: { slug: "premium", name: "Premium" },
    });
    const forB = await w.get("ownerB", "/api/v1/billing/overview").expect(200);
    expect(forB.body.data).toEqual({ complimentary: false, plan: null });
    expect(JSON.stringify(forB.body)).not.toContain("Premium");
    // Un tenant ajeno en la URL o el body no cambia el resultado: el tenantId sale de la sesion.
    const spoof = await w
      .get("ownerB", `/api/v1/billing/overview?tenantId=${w.tenantId.a}`)
      .set("X-Tenant-Id", w.tenantId.a)
      .expect(200);
    expect(spoof.body.data).toEqual({ complimentary: false, plan: null });
    expect(diffSnapshots(beforeA, await snapshotTenant(w.h.migrator, w.tenantId.a))).toEqual([]);
    expect(diffSnapshots(beforeB, await snapshotTenant(w.h.migrator, w.tenantId.b))).toEqual([]);
  });

  it("punta a punta: marcada -> checkout -> pago aprobado por webhook -> overview false con la marca todavia presente", async () => {
    await unconfirmedSubscription("a");
    await mark("a");
    expect(await overview("ownerA")).toMatchObject({ complimentary: true });

    await w.post("ownerA", "/api/v1/billing/checkout", { planSlug: "base" }).expect(201);
    expect((await overview("ownerA")).complimentary).toBe(false);
    const pendingId = String((await w.subscription("a")).pendingProviderSubscriptionId);
    w.provider.setSubscription({
      ...w.provider.subscription(pendingId)!,
      status: "authorized",
      nextPaymentDay: "2026-12-11",
    });
    const payment = await w.paymentFor("a", {
      providerSubscriptionId: pendingId,
      amount: Number((await w.subscription("a")).pendingPriceSnapshot),
    });
    expect((await w.deliver(payment)).body.data.outcome).toBe("applied");

    // Ya paga: suscripcion confirmada. La marca sigue ahi (la quita el superadmin), pero no alcanza para ser bonificada.
    expect((await w.subscription("a")).providerSubscriptionId).toBe(pendingId);
    expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
    const [row] = await w.q<{ reason: string | null }>(
      `SELECT "complimentaryReason" AS reason FROM "Tenant" WHERE "id" = $1`,
      [w.tenantId.a],
    );
    expect(row!.reason).toBe("Demo de SmartBusiness");
    await w.get("ownerA", "/api/v1/billing/subscription").expect(200);
  });

  it("las rutas de cobro no cambian por esto: una bonificada sigue pudiendo contratar por la API (D45.4)", async () => {
    await withoutSubscription("b");
    await mark("b");
    await w.post("ownerB", "/api/v1/billing/checkout", { planSlug: "premium" }).expect(201);
  });
});
