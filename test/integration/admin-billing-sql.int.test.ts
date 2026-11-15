import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSqlAdminBillingSource } from "../../src/db/repositories/admin-billing.repository.js";
import { withSuperadminContext, withTenantContext } from "../../src/shared/tenancy/index.js";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";

/**
 * Adaptador SQL del backoffice contra las tablas REALES de M8 (`Plan`, `Subscription`, `TenantFeature`; migracion 026) con
 * el rol `app` y `app.role = 'superadmin'` (M9-02, migracion 045). Prueba la lectura (resumen, plan, add-ons), la escritura
 * de add-ons con RLS, que NUNCA se pisan ni se borran las filas `source = 'plan'` y que un contexto de tenant no escribe.
 */
describe("adaptador SQL de planes y features (tablas reales de M8)", () => {
  let h: AuthHarness;
  let a: string;
  let b: string;
  const source = () => createSqlAdminBillingSource(h.sequelize);
  const asAdmin = <T>(fn: () => Promise<T>) => withSuperadminContext(h.sequelize, fn);

  beforeAll(async () => {
    h = await startAuthHarness();
  }, 240_000);
  afterEach(async () => {
    await h.migrator.query(
      `DELETE FROM "TenantFeature"; DELETE FROM "Subscription"; DELETE FROM "Plan";`,
    );
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  async function seedPlans(): Promise<void> {
    a = h.seed.a.id;
    b = h.seed.b.id;
    await h.migrator.query(
      `INSERT INTO "Plan" ("slug","name","features","priceAmount") VALUES ('premium','Premium','["blog","i18n"]'::jsonb, 5000000), ('base','Base','[]'::jsonb, 1000000)`,
    );
    await h.migrator.query(
      `INSERT INTO "Subscription" ("tenantId","planId","featuresSnapshot","priceSnapshot","currentPeriodEnd")
       SELECT $1, "id", '{"version":1,"planSlug":"premium","features":["blog","i18n"]}'::jsonb, 5000000, '2026-12-01' FROM "Plan" WHERE "slug" = 'premium'`,
      [a],
    );
  }

  it("lee el resumen de la suscripcion, el plan de cada tenant y filtra por plan (el rol app como superadmin)", async () => {
    await seedPlans();
    await asAdmin(async () => {
      const sub = await source().findSubscription(a);
      expect(sub?.summary).toEqual({
        planSlug: "premium",
        status: "active",
        billingCycle: "monthly",
        price: { amount: 5_000_000, currency: "ARS" },
        paymentProvider: "mercadopago",
        currentPeriodEnd: "2026-12-01",
      });
      expect(sub?.featuresSnapshot).toMatchObject({ features: ["blog", "i18n"] });
      expect(await source().findSubscription(b)).toBeNull();
      expect([...(await source().planSlugs([a, b])).entries()]).toEqual([[a, "premium"]]);
      expect(await source().tenantIdsWithPlan("premium")).toEqual([a]);
      expect(await source().tenantIdsWithPlan("base")).toEqual([]);
    });
  });

  it("escribe add-ons con RLS: inserta, actualiza y quita las filas manuales, y NUNCA toca las del plan", async () => {
    await seedPlans();
    await h.migrator.query(
      `INSERT INTO "TenantFeature" ("tenantId","featureKey","enabled","source") VALUES ($1,'i18n',true,'plan')`,
      [a],
    );
    await asAdmin(async () => {
      await source().replaceFeatureOverrides(a, [
        { featureKey: "metrics.segmented", enabled: true, source: "addon", config: { limite: 3 } },
        { featureKey: "blog", enabled: false, source: "custom", config: {} },
        // Una clave que ya es de una fila `plan`: el DO UPDATE NO la pisa.
        { featureKey: "i18n", enabled: false, source: "addon", config: {} },
      ]);
    });
    const rows = (
      await h.migrator.query(
        `SELECT "featureKey","enabled","source","config" FROM "TenantFeature" WHERE "tenantId" = $1 ORDER BY "featureKey"`,
        [a],
      )
    ).rows;
    expect(rows).toEqual([
      { featureKey: "blog", enabled: false, source: "custom", config: {} },
      { featureKey: "i18n", enabled: true, source: "plan", config: {} },
      { featureKey: "metrics.segmented", enabled: true, source: "addon", config: { limite: 3 } },
    ]);
    // Reemplazo completo: lo que falta se borra (menos la fila `plan`).
    await asAdmin(async () => {
      await source().replaceFeatureOverrides(a, []);
      expect((await source().listFeatureOverrides(a)).map((r) => r.featureKey)).toEqual(["i18n"]);
    });
    // El otro tenant no cambia.
    expect(
      (await h.migrator.query(`SELECT 1 FROM "TenantFeature" WHERE "tenantId" = $1`, [b])).rowCount,
    ).toBe(0);
  });

  it("un contexto de tenant no escribe TenantFeature (RLS) aunque el rol app tenga el privilegio", async () => {
    await seedPlans();
    await expect(
      withTenantContext(h.sequelize, a, () =>
        source().replaceFeatureOverrides(a, [
          { featureKey: "blog", enabled: true, source: "addon", config: {} },
        ]),
      ),
    ).rejects.toThrow();
    expect((await h.migrator.query(`SELECT 1 FROM "TenantFeature"`)).rowCount).toBe(0);
  });
});
