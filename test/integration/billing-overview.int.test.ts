import {
  BillingOverviewResponseSchema,
  BillingSubscriptionResponseSchema,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";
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
  });

  const overview = async (user: Parameters<BillingWorld["get"]>[0]) =>
    BillingOverviewResponseSchema.parse(
      (await w.get(user, "/api/v1/billing/overview").expect(200)).body,
    ).data!;
  const withoutSubscription = async (tenant: "a" | "b"): Promise<void> => {
    await w.q(`DELETE FROM "Payment" WHERE "tenantId" = $1`, [w.tenantId[tenant]]);
    await w.q(`DELETE FROM "Subscription" WHERE "tenantId" = $1`, [w.tenantId[tenant]]);
  };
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

  it("active sin fila Subscription: bonificada, sin plan; el 404 de /subscription no cambia", async () => {
    await withoutSubscription("b");
    expect(await overview("ownerB")).toEqual({ complimentary: true, plan: null });
    const res = await w.get("ownerB", "/api/v1/billing/subscription").expect(404);
    expect(res.body.code).toBe("NOT_FOUND");
  });

  it("active con Subscription sin providerSubscriptionId: bonificada, con el plan y sin montos ni ids del proveedor", async () => {
    await unconfirmedSubscription("a");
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
    await w.setTenantStatus("b", "provisioning");
    expect(await overview("ownerB")).toEqual({ complimentary: false, plan: null });
    await w.get("ownerB", "/api/v1/billing/subscription").expect(404);
  });

  it("past_due y blocked nunca son bonificada, aunque no haya suscripcion confirmada (ruta exenta del bloqueo)", async () => {
    await unconfirmedSubscription("a");
    for (const status of ["past_due", "blocked", "site_suspended", "canceled"]) {
      await w.setTenantStatus("a", status);
      expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
    }
  });

  it("active con un alta en curso (pendingProviderSubscriptionId, tras un checkout real): NO bonificada, y el plan elegido sin pagar no se muestra", async () => {
    await withoutSubscription("b");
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
    expect((await overview("ownerA")).complimentary).toBe(true);
    await w.post("ownerA", "/api/v1/billing/checkout", { planSlug: "base" }).expect(201);
    expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
  });

  it("active con pendingPlanId y su preaprobacion pendiente (el par es inseparable en la base): NO bonificada", async () => {
    await unconfirmedSubscription("a");
    await w.q(
      `UPDATE "Subscription" SET "pendingPlanId" = "planId", "pendingPriceSnapshot" = "priceSnapshot", "pendingProviderSubscriptionId" = $2 WHERE "tenantId" = $1`,
      [w.tenantId.a, "mp-pending-d45-1"],
    );
    expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
  });

  it("suscripcion cancelada con el tenant cancelado, o cualquier tenant distinto de active: NO bonificada", async () => {
    await unconfirmedSubscription("a");
    await w.q(`UPDATE "Subscription" SET "status" = 'canceled' WHERE "tenantId" = $1`, [
      w.tenantId.a,
    ]);
    await w.setTenantStatus("a", "canceled");
    expect(await overview("ownerA")).toEqual({ complimentary: false, plan: null });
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

  it("las rutas de cobro no cambian por esto: una bonificada sigue pudiendo contratar por la API (D45.4)", async () => {
    await withoutSubscription("b");
    await w.post("ownerB", "/api/v1/billing/checkout", { planSlug: "premium" }).expect(201);
  });
});
