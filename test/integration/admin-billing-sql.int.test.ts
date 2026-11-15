import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSqlAdminBillingSource } from "../../src/db/repositories/admin-billing.repository.js";
import { withSuperadminContext, withTenantContext } from "../../src/shared/tenancy/index.js";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";

/**
 * Adaptador SQL del backoffice contra las tablas REALES de M8 (`Plan`, `Subscription`, `TenantFeature`; migracion 026) con
 * el rol `app` y `app.role = 'superadmin'` (M9-02, migracion 045). La siembra del arnes deja a A en el plan `premium` con
 * el add-on `custom.priority` (a medida) y a B en `base` con `market.report` (add-on). Prueba la lectura (resumen, plan,
 * add-ons), la escritura de add-ons con RLS, que NUNCA se pisan ni se borran las filas `source = 'plan'` y que un
 * contexto de tenant no escribe.
 */
describe("adaptador SQL de planes y features (tablas reales de M8)", () => {
  let h: AuthHarness;
  let a: string;
  let b: string;
  const source = () => createSqlAdminBillingSource(h.sequelize);
  const asAdmin = <T>(fn: () => Promise<T>) => withSuperadminContext(h.sequelize, fn);
  const featuresOf = async (tenantId: string) =>
    (
      await h.migrator.query(
        `SELECT "featureKey","enabled","source","config" FROM "TenantFeature" WHERE "tenantId" = $1 ORDER BY "featureKey"`,
        [tenantId],
      )
    ).rows;

  beforeAll(async () => {
    h = await startAuthHarness();
  }, 240_000);
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });
  const ids = () => {
    a = h.seed.a.id;
    b = h.seed.b.id;
  };

  it("lee el resumen de la suscripcion, el plan de cada tenant y filtra por plan (el rol app como superadmin)", async () => {
    ids();
    await asAdmin(async () => {
      const sub = await source().findSubscription(a);
      expect(sub?.summary).toMatchObject({
        planSlug: "premium",
        status: "active",
        billingCycle: "monthly",
        paymentProvider: "mercadopago",
      });
      expect(sub?.summary.currentPeriodEnd).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(sub?.summary.price.amount).toBeGreaterThan(0);
      expect(sub?.featuresSnapshot).toMatchObject({ planSlug: "premium" });
      expect((await source().findSubscription(b))?.summary.planSlug).toBe("base");
      expect(Object.fromEntries(await source().planSlugs([a, b]))).toEqual({
        [a]: "premium",
        [b]: "base",
      });
      expect(await source().tenantIdsWithPlan("premium")).toEqual([a]);
      expect(await source().tenantIdsWithPlan("base")).toEqual([b]);
      expect(await source().tenantIdsWithPlan("full")).toEqual([]);
      expect((await source().listFeatureOverrides(a)).map((r) => r.featureKey)).toEqual([
        "custom.priority",
      ]);
    });
  });

  it("escribe add-ons con RLS: inserta, actualiza y quita las filas manuales, y NUNCA toca las del plan", async () => {
    ids();
    await h.migrator.query(
      `INSERT INTO "TenantFeature" ("tenantId","featureKey","enabled","source") VALUES ($1,'i18n',true,'plan')`,
      [a],
    );
    const before = await featuresOf(b);
    await asAdmin(async () => {
      await source().replaceFeatureOverrides(a, [
        { featureKey: "metrics.segmented", enabled: true, source: "addon", config: { limite: 3 } },
        { featureKey: "blog", enabled: false, source: "custom", config: {} },
        // Una clave que ya es de una fila `plan`: el DO UPDATE NO la pisa.
        { featureKey: "i18n", enabled: false, source: "addon", config: {} },
      ]);
    });
    expect(await featuresOf(a)).toEqual([
      { featureKey: "blog", enabled: false, source: "custom", config: {} },
      { featureKey: "i18n", enabled: true, source: "plan", config: {} },
      { featureKey: "metrics.segmented", enabled: true, source: "addon", config: { limite: 3 } },
    ]);
    // Reemplazo completo: lo que falta se borra (menos la fila `plan`; tambien se fue el `custom.priority` sembrado).
    await asAdmin(async () => {
      await source().replaceFeatureOverrides(a, []);
    });
    expect((await featuresOf(a)).map((r) => r.featureKey)).toEqual(["i18n"]);
    // El otro tenant no cambia.
    expect(await featuresOf(b)).toEqual(before);
  });

  it("un contexto de tenant no escribe TenantFeature (RLS) aunque el rol app tenga el privilegio", async () => {
    ids();
    const before = await featuresOf(a);
    await expect(
      withTenantContext(h.sequelize, a, () =>
        source().replaceFeatureOverrides(a, [
          { featureKey: "blog", enabled: true, source: "addon", config: {} },
        ]),
      ),
    ).rejects.toThrow();
    expect(await featuresOf(a)).toEqual(before);
  });
});
