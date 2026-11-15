import {
  PLAN_FEATURES,
  PLAN_NAMES,
  PLAN_SELLABLE_AT_LAUNCH,
  PLAN_SLUGS,
  type PlanSlug,
} from "@smartprop/shared";
import type { Sequelize } from "sequelize";

/**
 * PRECIOS DE PRUEBA, CLARAMENTE FALSOS (D24): en centavos de ARS (111100 = ARS 1.111,00). NO son precios comerciales:
 * los reales los carga el alumno en la tabla `Plan` antes de activar clientes (D14 sigue abierto). Estan escalonados
 * con digitos repetidos para que nadie los confunda con un precio de lista.
 */
export const TEST_PLAN_PRICES: Readonly<Record<PlanSlug, number>> = {
  base: 111_100,
  premium: 222_200,
  pro: 333_300,
  full: 444_400,
};

export interface SeedPlansResult {
  /** Planes creados por primera vez (con precio de PRUEBA). */
  created: PlanSlug[];
  /** Planes que ya existian: se actualizaron nombre, features y si se venden; el precio NO se toca. */
  updated: PlanSlug[];
}

/**
 * Carga (idempotente) los 4 planes de D5: nombre, features (`PLAN_FEATURES`, la tabla cerrada de D5, acumulativa) y
 * si se venden al lanzamiento (Base y Premium; Pro y Full "Proximamente").
 *
 * - Un plan nuevo nace con su precio de PRUEBA (`TEST_PLAN_PRICES`).
 * - Un plan que ya existe conserva su precio: volver a correr el seed NUNCA pisa un precio real cargado a mano. Si D5
 *   cambia las features de un plan, se actualizan aca, pero los `featuresSnapshot` ya contratados NO cambian (solo un
 *   cambio de plan los regraba).
 * Usa la conexion del rol `migrator` (la API no escribe `Plan`: el rol `app` solo lo lee).
 */
export async function seedPlans(sequelize: Sequelize): Promise<SeedPlansResult> {
  const result: SeedPlansResult = { created: [], updated: [] };
  await sequelize.transaction(async (transaction) => {
    for (const slug of PLAN_SLUGS) {
      const [rows] = (await sequelize.query(
        `INSERT INTO "Plan" ("slug", "name", "features", "priceAmount", "currency", "billingCycle", "isSellable")
         VALUES ($1, $2, $3::jsonb, $4, 'ARS', 'monthly', $5)
         ON CONFLICT ("slug") DO UPDATE
           SET "name" = EXCLUDED."name", "features" = EXCLUDED."features",
               "isSellable" = EXCLUDED."isSellable", "updatedAt" = now()
         RETURNING (xmax = 0) AS inserted`,
        {
          bind: [
            slug,
            PLAN_NAMES[slug],
            JSON.stringify([...PLAN_FEATURES[slug]]),
            TEST_PLAN_PRICES[slug],
            PLAN_SELLABLE_AT_LAUNCH[slug],
          ],
          transaction,
        },
      )) as [Array<{ inserted: boolean }>, unknown];
      (rows[0]?.inserted ? result.created : result.updated).push(slug);
    }
  });
  return result;
}
