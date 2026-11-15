import { PLAN_FEATURES, PLAN_NAMES, PLAN_SLUGS, PlanSchema } from "@smartprop/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SeedPlansError,
  assertSeedPlansAllowed,
  seedPlans,
  TEST_PLAN_PRICES,
} from "../../src/db/seeds/seed-plans.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import type { Sequelize } from "sequelize";

/**
 * Seed de los 4 planes (M8-02, D5, D24): features de D5, solo Base y Premium en venta, precios de PRUEBA claramente
 * falsos que el seed nunca pisa una vez cargados los reales.
 */
describe("seed de planes (M8-02, D24)", () => {
  let pg: TestPostgres;
  let migrator: Sequelize;

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = connectSequelize(pg.migratorUri, { poolMax: 2 });
  }, 240_000);
  afterAll(async () => {
    await migrator?.close();
    await pg?.stop();
  });

  const rows = async () =>
    (
      (await migrator.query(`SELECT * FROM "Plan" ORDER BY "priceAmount"`))[0] as Array<
        Record<string, unknown>
      >
    ).map((row) => PlanSchema.parse(row));

  it("crea los 4 planes con las features de D5 (acumulativas) y solo Base y Premium en venta", async () => {
    const result = await seedPlans(migrator);
    expect(result.created).toEqual([...PLAN_SLUGS]);
    expect(result.updated).toEqual([]);
    const plans = await rows();
    expect(plans.map((plan) => plan.slug)).toEqual(["base", "premium", "pro", "full"]);
    for (const plan of plans) {
      expect(plan.name).toBe(PLAN_NAMES[plan.slug]);
      expect(plan.features).toEqual([...PLAN_FEATURES[plan.slug]]);
      // Precios de PRUEBA: ninguno se vende hasta que el alumno cargue los reales (D24).
      expect(plan.isSellable).toBe(false);
      expect(plan.currency).toBe("ARS");
      expect(plan.billingCycle).toBe("monthly");
      expect(Number.isInteger(plan.priceAmount)).toBe(true);
    }
    expect(plans.filter((plan) => plan.isSellable)).toEqual([]);
    // Cada plan incluye al anterior (D5).
    for (let i = 1; i < plans.length; i += 1) {
      for (const key of plans[i - 1]!.features) expect(plans[i]!.features).toContain(key);
    }
  });

  it("los precios sembrados son los de PRUEBA, escalonados y con digitos repetidos (no son de lista)", async () => {
    const prices = Object.fromEntries((await rows()).map((plan) => [plan.slug, plan.priceAmount]));
    expect(prices).toEqual(TEST_PLAN_PRICES);
    // Multiplos de 1111 (111100, 222200, ...): imposibles de confundir con una lista de precios real.
    for (const amount of Object.values(TEST_PLAN_PRICES)) expect(amount % 1111).toBe(0);
  });

  it("es idempotente y NO pisa un precio real cargado a mano; si D5 cambia las features, las actualiza", async () => {
    await migrator.query(`UPDATE "Plan" SET "priceAmount" = 987654 WHERE "slug" = 'premium'`);
    await migrator.query(
      `UPDATE "Plan" SET "features" = '[]'::jsonb, "isSellable" = true WHERE "slug" = 'base'`,
    );
    const result = await seedPlans(migrator);
    expect(result.created).toEqual([]);
    expect(result.updated).toEqual([...PLAN_SLUGS]);
    const byPlan = Object.fromEntries((await rows()).map((plan) => [plan.slug, plan]));
    expect(byPlan.premium?.priceAmount).toBe(987_654);
    expect(byPlan.base?.features).toEqual([...PLAN_FEATURES.base]);
    // Lo que el alumno marco vendible al cargar el precio real NO se pisa.
    expect(byPlan.base?.isSellable).toBe(true);
    // Una tercera corrida no cambia nada.
    await seedPlans(migrator);
    expect(await rows()).toEqual(
      Object.values(byPlan).sort((a, b) => a.priceAmount - b.priceAmount),
    );
  });

  it("la base rechaza lo que el catalogo no admite: moneda USD, monto negativo o con tope, slug o ciclo desconocidos", async () => {
    const bad = [
      `UPDATE "Plan" SET "currency" = 'USD' WHERE "slug" = 'base'`,
      `UPDATE "Plan" SET "priceAmount" = -1 WHERE "slug" = 'base'`,
      `UPDATE "Plan" SET "priceAmount" = 1000000001 WHERE "slug" = 'base'`,
      `UPDATE "Plan" SET "slug" = 'enterprise' WHERE "slug" = 'base'`,
      `UPDATE "Plan" SET "billingCycle" = 'yearly' WHERE "slug" = 'base'`,
      `UPDATE "Plan" SET "features" = '{}'::jsonb WHERE "slug" = 'base'`,
    ];
    for (const sql of bad) {
      await expect(migrator.query(sql), sql).rejects.toMatchObject({
        parent: { code: "23514" },
      });
    }
  });

  it("con NODE_ENV=production el seed se niega (precios de prueba) salvo --allow-production", () => {
    expect(() => assertSeedPlansAllowed({ nodeEnv: "production", allowProduction: false })).toThrow(
      SeedPlansError,
    );
    expect(() =>
      assertSeedPlansAllowed({ nodeEnv: "production", allowProduction: true }),
    ).not.toThrow();
    for (const nodeEnv of ["development", "test", undefined]) {
      expect(() => assertSeedPlansAllowed({ nodeEnv, allowProduction: false })).not.toThrow();
    }
  });
});
