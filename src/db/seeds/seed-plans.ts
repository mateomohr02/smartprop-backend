import {
  BILLING_CYCLES,
  PLAN_FEATURES,
  PLAN_NAMES,
  PLAN_SLUGS,
  type BillingCycle,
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

/**
 * PRECIOS DE PRUEBA de la configuracion (D14, D43.2), claramente falsos y alineados con los de la demo del sitio comercial
 * (`apps/smartprop`, `PRICING`): en la unidad minima de ARS. `call` = «en llamada» (con descuento), `list` = de lista.
 * Pro y Full no se venden al lanzamiento: llevan un valor falso para que el catalogo no tenga ceros.
 */
export const TEST_SETUP_PRICES: Readonly<Record<PlanSlug, { call: number; list: number }>> = {
  base: { call: 2_222_200, list: 3_333_300 },
  premium: { call: 5_555_500, list: 6_666_600 },
  pro: { call: 7_777_700, list: 8_888_800 },
  full: { call: 9_999_900, list: 9_999_900 },
};

/**
 * Precio de PRUEBA de cada ciclo (D43.4), por plan: porcentaje del precio mensual multiplicado por los meses del ciclo
 * (trimestral 95 %, semestral 90 %, anual 80 %). Es un dato de prueba, no una politica de descuentos: el humano carga los
 * precios reales en `PlanPrice`. Aritmetica entera y a monedas de peso (multiplo de 100).
 */
const CYCLE_MONTHS: Readonly<Record<BillingCycle, number>> = {
  monthly: 1,
  quarterly: 3,
  semiannual: 6,
  annual: 12,
};
const CYCLE_PERCENT: Readonly<Record<BillingCycle, number>> = {
  monthly: 100,
  quarterly: 95,
  semiannual: 90,
  annual: 80,
};
export function testCyclePrice(monthly: number, cycle: BillingCycle): number {
  return Math.round((monthly * CYCLE_MONTHS[cycle] * CYCLE_PERCENT[cycle]) / 10_000) * 100;
}

export class SeedPlansError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedPlansError";
  }
}

/**
 * El seed carga precios de PRUEBA: con `NODE_ENV=production` se niega (un plan con precio falso no se puede vender en
 * produccion), salvo un flag explicito de quien lo corre.
 */
export function assertSeedPlansAllowed(options: {
  nodeEnv: string | undefined;
  allowProduction: boolean;
}): void {
  if (options.nodeEnv === "production" && !options.allowProduction) {
    throw new SeedPlansError(
      "db:seed:plans no corre con NODE_ENV=production (carga precios de PRUEBA); cargue los planes reales a mano o agregue --allow-production",
    );
  }
}

export interface SeedPlansResult {
  /** Planes creados por primera vez (con precio de PRUEBA). */
  created: PlanSlug[];
  /** Planes que ya existian: se actualizaron nombre, features y si se venden; el precio NO se toca. */
  updated: PlanSlug[];
  /** Precios por ciclo (`PlanPrice`) creados; los que ya existian no se tocan. */
  pricesCreated: number;
  /** Tenants con suscripcion confirmada que quedaron con la configuracion bonificada (D43.3): no vuelven a pagarla. */
  setupWaived: number;
}

/**
 * Carga (idempotente) los 4 planes de D5: nombre, features (`PLAN_FEATURES`, la tabla cerrada de D5, acumulativa) y
 * si se venden al lanzamiento (Base y Premium; Pro y Full "Proximamente").
 *
 * - Un plan nuevo nace con su precio de PRUEBA (`TEST_PLAN_PRICES`) y `isSellable = false`: no se vende hasta que el alumno
 *   cargue el precio real y lo marque vendible (D24; al lanzamiento Base y Premium, D5).
 * - Un plan que ya existe conserva su precio: volver a correr el seed NUNCA pisa un precio real cargado a mano. Si D5
 *   cambia las features de un plan, se actualizan aca, pero los `featuresSnapshot` ya contratados NO cambian (solo un
 *   cambio de plan los regraba).
 * Usa la conexion del rol `migrator` (la API no escribe `Plan`: el rol `app` solo lo lee).
 */
export async function seedPlans(sequelize: Sequelize): Promise<SeedPlansResult> {
  const result: SeedPlansResult = {
    created: [],
    updated: [],
    pricesCreated: 0,
    setupWaived: 0,
  };
  await sequelize.transaction(async (transaction) => {
    for (const slug of PLAN_SLUGS) {
      const [rows] = (await sequelize.query(
        `INSERT INTO "Plan" ("slug", "name", "features", "priceAmount", "currency", "billingCycle", "isSellable")
         VALUES ($1, $2, $3::jsonb, $4, 'ARS', 'monthly', false)
         ON CONFLICT ("slug") DO UPDATE
           SET "name" = EXCLUDED."name", "features" = EXCLUDED."features", "updatedAt" = now()
         RETURNING (xmax = 0) AS inserted`,
        {
          bind: [
            slug,
            PLAN_NAMES[slug],
            JSON.stringify([...PLAN_FEATURES[slug]]),
            TEST_PLAN_PRICES[slug],
          ],
          transaction,
        },
      )) as [Array<{ inserted: boolean }>, unknown];
      (rows[0]?.inserted ? result.created : result.updated).push(slug);

      // D43.2: arancel de configuracion de PRUEBA, solo si el plan no tiene ninguno cargado (nunca pisa uno real).
      await sequelize.query(
        `UPDATE "Plan" SET "setupCallAmount" = $2, "setupListAmount" = $3, "updatedAt" = now()
          WHERE "slug" = $1 AND "setupCallAmount" = 0 AND "setupListAmount" = 0`,
        {
          bind: [slug, TEST_SETUP_PRICES[slug].call, TEST_SETUP_PRICES[slug].list],
          transaction,
        },
      );
      // D43.4: un precio de PRUEBA por ciclo; los que ya existen (reales o de una corrida anterior) no se tocan.
      for (const cycle of BILLING_CYCLES) {
        const [, meta] = (await sequelize.query(
          `INSERT INTO "PlanPrice" ("planId", "billingCycle", "amount", "currency")
           SELECT "id", $2, CASE WHEN $2 = 'monthly' THEN "priceAmount" ELSE $3::integer END, 'ARS'
             FROM "Plan" WHERE "slug" = $1
           ON CONFLICT ("planId", "billingCycle") DO NOTHING`,
          {
            bind: [slug, cycle, testCyclePrice(TEST_PLAN_PRICES[slug], cycle)],
            transaction,
          },
        )) as [unknown, { rowCount: number }];
        result.pricesCreated += meta.rowCount;
      }
    }
    // D43.3: los tenants que ya tienen una suscripcion confirmada (la demo y los clientes anteriores) quedan con la configuracion
    // bonificada; sin esto el alta de un tenant sembrado seguiria bloqueada por `SETUP_REQUIRED`. No toca a quien ya tiene un
    // cobro de configuracion de cualquier estado.
    const [, waived] = (await sequelize.query(
      `INSERT INTO "Charge" ("tenantId", "kind", "status", "planId", "billingCycle", "amount", "currency",
                              "priceVariant", "waivedReason")
       SELECT s."tenantId", 'setup', 'waived', s."planId", 'monthly', 0, s."currency", 'list',
              'Cliente de demostracion (D43)'
         FROM "Subscription" s
        WHERE s."providerSubscriptionId" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM "Charge" c WHERE c."tenantId" = s."tenantId" AND c."kind" = 'setup')`,
      { transaction },
    )) as [unknown, { rowCount: number }];
    result.setupWaived = waived.rowCount;
  });
  return result;
}
