import { randomUUID } from "node:crypto";
import { FEATURE_KEYS, PLAN_FEATURES, type FeatureKey } from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createBillingFeatureWiring,
  createDbFeatureGate,
  createEffectiveFeatureReader,
} from "../../src/modules/billing/billing.features.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";
import { prepareInventoryWorld, type InventoryWorld } from "../../test-utils/inventory-fixtures.js";
import { startPublicSiteWorld, type PublicSiteWorld } from "../../test-utils/public-site-world.js";

/**
 * Features reales (M8-02, D5, D24): `requireFeature`, los servicios y el sitio leen `Subscription.featuresSnapshot` +
 * `TenantFeature` de la base. Postgres real con RLS y dos tenants (A: Premium con un add-on a medida; B: Base con un
 * add-on). Cubre: la compuerta, datos hostiles (falla cerrado), el aislamiento entre tenants, `requireFeature` por HTTP
 * (metricas) y el sitio publico (idiomas y blog).
 */
describe("features reales por plan (M8-02)", () => {
  let h: AuthHarness;
  let w: InventoryWorld;

  beforeAll(async () => {
    h = await startAuthHarness({ metricPartitions: { from: "2026-11-01", to: "2026-11-20" } });
  }, 240_000);
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(async () => {
    await h.reset();
    w = await prepareInventoryWorld(h);
  });

  const setSnapshot = async (tenant: "a" | "b", snapshot: unknown): Promise<void> => {
    await h.migrator.query(
      `UPDATE "Subscription" SET "featuresSnapshot" = $2::jsonb WHERE "tenantId" = $1`,
      [h.seed[tenant].id, JSON.stringify(snapshot)],
    );
  };

  /** Features efectivas de un tenant, leidas dentro de SU contexto con la compuerta real. */
  const effective = (tenant: "a" | "b"): Promise<FeatureKey[]> => {
    const reader = createEffectiveFeatureReader();
    return withTenantContext(h.sequelize, h.seed[tenant].id, () =>
      reader.effectiveFeatures(h.seed[tenant].id),
    );
  };

  describe("compuerta (FeatureGate) y lectura efectiva", () => {
    it("A (Premium + add-on a medida) y B (Base + add-on) ven las features de SU plan y de SU add-on", async () => {
      expect((await effective("a")).sort()).toEqual(
        [...new Set<FeatureKey>([...PLAN_FEATURES.premium, "custom.priority"])].sort(),
      );
      expect((await effective("b")).sort()).toEqual(
        [...new Set<FeatureKey>([...PLAN_FEATURES.base, "market.report"])].sort(),
      );
    });

    it("la compuerta responde por clave y cierra lo que el plan no incluye", async () => {
      const gate = createDbFeatureGate(createEffectiveFeatureReader());
      const ask = (tenant: "a" | "b", feature: string) =>
        withTenantContext(h.sequelize, h.seed[tenant].id, () =>
          gate.isEnabled({ tenantId: h.seed[tenant].id, tenantStatus: "active", feature }),
        );
      expect(await ask("a", "metrics.segmented")).toBe(true);
      expect(await ask("b", "metrics.segmented")).toBe(false);
      expect(await ask("b", "blog")).toBe(true);
      // Clave que no existe: nunca se habilita.
      expect(await ask("a", "no.existe")).toBe(false);
      expect(await ask("a", "__proto__")).toBe(false);
      expect(await ask("a", "")).toBe(false);
    });

    it("pregunta por OTRO tenant desde el contexto de uno: falla cerrado (no consulta ni habilita)", async () => {
      const gate = createDbFeatureGate(createEffectiveFeatureReader());
      const asked = await withTenantContext(h.sequelize, h.seed.b.id, () =>
        gate.isEnabled({
          tenantId: h.seed.a.id,
          tenantStatus: "active",
          feature: "metrics.segmented",
        }),
      );
      expect(asked).toBe(false);
    });

    it("falla cerrado ante un snapshot hostil o ilegible: nada habilitado por el plan", async () => {
      const hostile: unknown[] = [
        {},
        { version: 1, planSlug: "full" },
        { version: 1, planSlug: "full", features: "ai" },
        { version: 1, planSlug: "full", features: { 0: "ai" } },
        { version: 99, planSlug: "premium", features: ["no.existe", "otra.rara", 7, null, {}] },
        { features: [{ key: "ai" }] },
      ];
      for (const snapshot of hostile) {
        await setSnapshot("a", snapshot);
        // El add-on a medida de A sigue sumando; del plan no entra nada.
        expect(await effective("a"), JSON.stringify(snapshot)).toEqual(["custom.priority"]);
      }
    });

    it("la base rechaza un snapshot que no es un objeto (null, texto, arreglo, numero): CHECK de la migracion 026", async () => {
      for (const bad of ["null", '"premium"', '["blog"]', "7"]) {
        await expect(
          h.migrator.query(
            `UPDATE "Subscription" SET "featuresSnapshot" = $2::jsonb WHERE "tenantId" = $1`,
            [h.seed.a.id, bad],
          ),
          bad,
        ).rejects.toMatchObject({ code: "23514" });
      }
    });

    it("tolera un snapshot de una version mas nueva: usa las claves que conoce e ignora las demas", async () => {
      await setSnapshot("a", {
        version: 2,
        planSlug: "premium",
        features: ["i18n", "clave.del.futuro", "blog"],
      });
      expect((await effective("a")).sort()).toEqual(["blog", "custom.priority", "i18n"]);
    });

    it("una fila TenantFeature con enabled=false NO quita una feature del plan (D24); enabled=true suma", async () => {
      await h.migrator.query(
        `INSERT INTO "TenantFeature" ("tenantId","featureKey","enabled","source") VALUES ($1,'blog',false,'custom')`,
        [h.seed.b.id],
      );
      expect(await effective("b")).toContain("blog");
      await h.migrator.query(
        `INSERT INTO "TenantFeature" ("tenantId","featureKey","enabled","source") VALUES ($1,'i18n',true,'addon')`,
        [h.seed.b.id],
      );
      expect(await effective("b")).toContain("i18n");
    });

    it("sin suscripcion (piloto sin fila) solo cuentan los add-ons habilitados", async () => {
      await h.migrator.query(`DELETE FROM "Payment" WHERE "tenantId" = $1`, [h.seed.b.id]);
      await h.migrator.query(`DELETE FROM "Subscription" WHERE "tenantId" = $1`, [h.seed.b.id]);
      expect(await effective("b")).toEqual(["market.report"]);
      await h.migrator.query(`DELETE FROM "TenantFeature" WHERE "tenantId" = $1`, [h.seed.b.id]);
      expect(await effective("b")).toEqual([]);
    });

    it("cambiar Plan.features NO toca los snapshots ya contratados; solo un regrabado los cambia", async () => {
      await h.migrator.query(`UPDATE "Plan" SET "features" = '[]'::jsonb WHERE "slug" = 'premium'`);
      try {
        expect(await effective("a")).toContain("metrics.segmented");
      } finally {
        await h.migrator.query(
          `UPDATE "Plan" SET "features" = $1::jsonb WHERE "slug" = 'premium'`,
          [JSON.stringify(PLAN_FEATURES.premium)],
        );
      }
    });

    it("la lectura se memoiza por transaccion: varias features, una sola consulta a Subscription", async () => {
      const wiring = createBillingFeatureWiring();
      const spy: string[] = [];
      const logging = (sql: string): void => {
        if (sql.includes('FROM "Subscription"')) spy.push(sql);
      };
      // `options` no es parte de la API tipada de Sequelize, pero es donde guarda el `logging` de la instancia.
      const options = (h.sequelize as unknown as { options: { logging: unknown } }).options;
      options.logging = logging;
      try {
        await withTenantContext(h.sequelize, h.seed.a.id, async () => {
          for (const feature of ["blog", "i18n", "metrics.segmented", "metrics.funnel"]) {
            await wiring.gate.isEnabled({
              tenantId: h.seed.a.id,
              tenantStatus: "active",
              feature,
            });
          }
        });
      } finally {
        options.logging = false;
      }
      expect(spy).toHaveLength(1);
    });

    it("cubre todas las claves de feature: el plan Full habilita todas las del catalogo", async () => {
      await setSnapshot("a", { version: 1, planSlug: "full", features: PLAN_FEATURES.full });
      const features = await effective("a");
      for (const key of FEATURE_KEYS) expect(features, key).toContain(key);
    });
  });

  describe("requireFeature por HTTP (metricas, segmentadas)", () => {
    const build = () => h.build({}, undefined, { metrics: {} }).app;
    const url = "/api/v1/metrics/traffic?from=2026-11-10&to=2026-11-12&groupBy=channel";

    it("A (Premium) accede; B (Base) recibe 403 FEATURE_NOT_AVAILABLE sin datos", async () => {
      const app = build();
      await request(app).get(url).set(w.as("ownerA")).expect(200);
      const denied = await request(app).get(url).set(w.as("ownerB")).expect(403);
      expect(denied.body.code).toBe("FEATURE_NOT_AVAILABLE");
      expect(JSON.stringify(denied.body)).not.toContain(h.seed.a.id);
    });

    it("un snapshot hostil cierra la ruta: 403 y no 500", async () => {
      const app = build();
      await setSnapshot("a", { version: 1, planSlug: "premium", features: "metrics.segmented" });
      const res = await request(app).get(url).set(w.as("ownerA")).expect(403);
      expect(res.body.code).toBe("FEATURE_NOT_AVAILABLE");
    });

    it("regrabar el snapshot de B con Premium le abre la ruta (cambio de plan)", async () => {
      const app = build();
      await request(app).get(url).set(w.as("ownerB")).expect(403);
      await setSnapshot("b", { version: 1, planSlug: "premium", features: PLAN_FEATURES.premium });
      await request(app).get(url).set(w.as("ownerB")).expect(200);
    });

    it("se prueba con un tenant inexistente en la compuerta: sin fila, sin features (no revienta)", async () => {
      const gate = createDbFeatureGate(createEffectiveFeatureReader());
      const ghost = randomUUID();
      const asked = await withTenantContext(h.sequelize, ghost, () =>
        gate.isEnabled({ tenantId: ghost, tenantStatus: null, feature: "blog" }),
      );
      expect(asked).toBe(false);
    });
  });
});

describe("el sitio publico lee las features reales (M8-02)", () => {
  let site: PublicSiteWorld;

  beforeAll(async () => {
    site = await startPublicSiteWorld({ realFeatures: true });
  }, 240_000);
  afterAll(async () => {
    await site?.close();
  });
  beforeEach(async () => {
    await site.reset();
  });

  const siteOf = async (tenant: "a" | "b") =>
    (await site.get("/api/v1/public/site", { tenant }).expect(200)).body.data as {
      locales: { enabled: string[] };
      capabilities: { blog: boolean };
    };

  it("A (Premium: ES+PT con i18n) sirve los dos idiomas; con el snapshot de Base, solo el principal", async () => {
    expect((await siteOf("a")).locales.enabled).toEqual(["es", "pt"]);
    await site.migrator.query(
      `UPDATE "Subscription" SET "featuresSnapshot" = $2::jsonb WHERE "tenantId" = $1`,
      [site.tenantId.a, JSON.stringify({ version: 1, planSlug: "base", features: ["blog"] })],
    );
    expect((await siteOf("a")).locales.enabled).toEqual(["es"]);
  });

  it("el blog se anuncia segun el plan del tenant (Base lo incluye); sin la feature, no", async () => {
    expect((await siteOf("b")).capabilities.blog).toBe(true);
    await site.migrator.query(
      `UPDATE "Subscription" SET "featuresSnapshot" = '{"version":1,"planSlug":"base","features":[]}'::jsonb WHERE "tenantId" = $1`,
      [site.tenantId.b],
    );
    expect((await siteOf("b")).capabilities.blog).toBe(false);
  });

  it("un snapshot corrupto no abre nada: el sitio de A queda en su idioma principal y sin blog", async () => {
    await site.migrator.query(
      `UPDATE "Subscription" SET "featuresSnapshot" = '{"features":"i18n"}'::jsonb WHERE "tenantId" = $1`,
      [site.tenantId.a],
    );
    const res = await siteOf("a");
    expect(res.locales.enabled).toEqual(["es"]);
    expect(res.capabilities.blog).toBe(false);
  });
});
