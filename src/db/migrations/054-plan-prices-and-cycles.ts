import { BILLING_CURRENCIES, BILLING_CYCLES, MAX_BILLING_AMOUNT } from "@smartprop/shared";
import { type Migration, sqlList } from "../sql.js";

/**
 * D43.2 y D43.4 (expand: ninguna columna ni valor existente deja de valer; la API anterior sigue funcionando).
 *
 * - `PlanPrice`: precio de cada plan en cada ciclo (`BILLING_CYCLES`). Catalogo GLOBAL como `Plan` (sin `tenantId` ni datos
 *   personales; excepcion justificada del catalogo de aislamiento): el rol `app` solo LEE; los precios los carga el seed con el
 *   rol `migrator` (D24.1). Unico por (plan, ciclo). Los planes que ya existen reciben su precio MENSUAL desde
 *   `Plan.priceAmount` (que se mantiene como el precio mensual hasta una migracion de contraccion, D43.4).
 * - `Plan.setupListAmount` / `Plan.setupCallAmount`: arancel de configuracion de lista y «en llamada» (D14, D43.2), en la
 *   unidad minima de ARS. Nacen en 0 = «sin precio cargado»: con 0 la API NO genera un link de pago.
 * - `Plan.billingCycle` y `Subscription.billingCycle`: el CHECK pasa a admitir los cuatro ciclos (los demas valores siguen
 *   siendo validos). `Plan.billingCycle` sigue siendo `monthly`.
 * - `Subscription.pendingBillingCycle`: ciclo del cambio programado (downgrade o cambio de periodo, D43.5); solo con un plan
 *   pendiente.
 * - `Subscription.providerAmountTarget`: monto (unidad minima) que la preaprobacion DEBE tener en Mercado Pago tras un upgrade
 *   (D43.5). No nulo = sincronizacion pendiente: la API reintenta `PUT /preapproval/{id}` (idempotente) hasta lograrlo.
 * - `Subscription.providerCancelledAt`: Mercado Pago informo la preaprobacion vigente como cancelada (D43.7); la suscripcion
 *   sigue su ciclo por tiempo y el dueño regulariza con un checkout nuevo.
 */
const AMOUNT_CHECK = (column: string): string =>
  `CHECK ("${column}" BETWEEN 0 AND ${String(MAX_BILLING_AMOUNT)})`;

export const migration: Migration = {
  name: "054-plan-prices-and-cycles",
  async up(run) {
    await run(`
      CREATE TABLE "PlanPrice" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "planId" uuid NOT NULL REFERENCES "Plan" ("id") ON DELETE RESTRICT,
        "billingCycle" text NOT NULL,
        "amount" integer NOT NULL,
        "currency" text NOT NULL DEFAULT 'ARS',
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PlanPrice_planId_billingCycle_key" UNIQUE ("planId", "billingCycle"),
        CONSTRAINT "PlanPrice_billingCycle_check" CHECK ("billingCycle" IN (${sqlList(BILLING_CYCLES)})),
        CONSTRAINT "PlanPrice_amount_check" ${AMOUNT_CHECK("amount")},
        CONSTRAINT "PlanPrice_currency_check" CHECK ("currency" IN (${sqlList(BILLING_CURRENCIES)}))
      );
      GRANT SELECT ON "PlanPrice" TO app;

      -- Expand: cada plan existente conserva su precio mensual como PlanPrice mensual.
      INSERT INTO "PlanPrice" ("planId", "billingCycle", "amount", "currency")
        SELECT "id", 'monthly', "priceAmount", "currency" FROM "Plan"
        ON CONFLICT DO NOTHING;

      ALTER TABLE "Plan" ADD COLUMN "setupListAmount" integer NOT NULL DEFAULT 0;
      ALTER TABLE "Plan" ADD COLUMN "setupCallAmount" integer NOT NULL DEFAULT 0;
      ALTER TABLE "Plan" ADD CONSTRAINT "Plan_setupListAmount_check" ${AMOUNT_CHECK("setupListAmount")};
      ALTER TABLE "Plan" ADD CONSTRAINT "Plan_setupCallAmount_check" ${AMOUNT_CHECK("setupCallAmount")};

      ALTER TABLE "Plan" DROP CONSTRAINT IF EXISTS "Plan_billingCycle_check";
      ALTER TABLE "Plan" ADD CONSTRAINT "Plan_billingCycle_check"
        CHECK ("billingCycle" IN (${sqlList(BILLING_CYCLES)}));
      ALTER TABLE "Subscription" DROP CONSTRAINT IF EXISTS "Subscription_billingCycle_check";
      ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_billingCycle_check"
        CHECK ("billingCycle" IN (${sqlList(BILLING_CYCLES)}));

      ALTER TABLE "Subscription" ADD COLUMN "pendingBillingCycle" text;
      ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_pendingBillingCycle_check"
        CHECK ("pendingBillingCycle" IS NULL OR "pendingBillingCycle" IN (${sqlList(BILLING_CYCLES)}));
      -- Coherencia con el par pendiente de la 026: un ciclo pendiente solo existe junto a un plan pendiente.
      ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_pendingBillingCycle_pair_check"
        CHECK ("pendingBillingCycle" IS NULL OR "pendingPlanId" IS NOT NULL);
      ALTER TABLE "Subscription" ADD COLUMN "providerAmountTarget" integer;
      ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_providerAmountTarget_check"
        CHECK ("providerAmountTarget" IS NULL OR "providerAmountTarget" BETWEEN 1 AND ${String(MAX_BILLING_AMOUNT)});
      ALTER TABLE "Subscription" ADD COLUMN "providerCancelledAt" timestamptz;
    `);
  },

  async down(run) {
    // Los valores nuevos de ciclo no existen en una base anterior: se vuelve a la lista de la 026 (solo mensual) tras
    // normalizar. Un `down` en produccion pierde los precios por ciclo: es solo para desarrollo y pruebas.
    await run(`
      ALTER TABLE "Subscription" DROP COLUMN IF EXISTS "providerCancelledAt";
      ALTER TABLE "Subscription" DROP COLUMN IF EXISTS "providerAmountTarget";
      ALTER TABLE "Subscription" DROP COLUMN IF EXISTS "pendingBillingCycle";
      ALTER TABLE "Plan" DROP COLUMN IF EXISTS "setupCallAmount";
      ALTER TABLE "Plan" DROP COLUMN IF EXISTS "setupListAmount";
      DROP TABLE IF EXISTS "PlanPrice";
    `);
  },
};
