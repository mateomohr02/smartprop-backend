import {
  BILLING_CURRENCIES,
  BILLING_CYCLES,
  FEATURE_KEYS,
  MAX_BILLING_AMOUNT,
  PAYMENT_PROVIDERS,
  PLAN_SLUGS,
  PROVIDER_ID_REGEX,
  SUBSCRIPTION_STATUSES,
  TENANT_FEATURE_SOURCES,
} from "@smartprop/shared";
import { ROLE_EXPR, tenantIsolationPolicy } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * Planes, suscripciones y features por tenant (M8-02; docs/modelo-datos.md E01, D5, D11, D14, D24).
 *
 * - `Plan`: catalogo GLOBAL sin datos personales (slug, features, precio). Excepcion justificada del catalogo de
 *   aislamiento: sin `tenantId` ni RLS; el rol `app` solo tiene SELECT (los precios y las features las carga el
 *   seed con el rol `migrator`; D24: los precios reales los carga el alumno). Un tenant no puede modificarlo.
 * - `Subscription`: UNA por tenant (`UNIQUE (tenantId)`). `featuresSnapshot` copia las features del plan al contratar
 *   (D5) y se regraba al cambiar de plan; `priceSnapshot` es el precio que se cobra a ese tenant. `currentPeriodEnd` es
 *   el ultimo dia cubierto (calendario del tenant).
 *   Columnas internas de M8-03 (PEDIDO para contracts/docs, ver el informe): `pendingPlanId` y
 *   `pendingProviderSubscriptionId` guardan un alta o cambio de plan que todavia no se cobro (D24: alta y upgrade
 *   rigen al confirmarse el pago, el downgrade al fin del periodo); `providerSubscriptionId` queda nulo hasta que el
 *   primer pago aprobado confirma la suscripcion.
 * - `TenantFeature`: add-ons y features a medida encima del plan (D1.1), PK `(tenantId, featureKey)`. El rol `app`
 *   solo LEE: nadie del tenant se habilita una feature; la escritura es del superadmin (M9, con su propia migracion).
 *
 * Aislamiento (smartprop-aislamiento): `Subscription` y `TenantFeature` llevan `tenantId NOT NULL`, indices que empiezan
 * por `tenantId` y RLS `ENABLE` + `FORCE` con `tenantIsolationPolicy()` en ESTA migracion. El superadmin LEE ambas (D20:
 * el backoffice las necesita); `system` no lee ninguna aca (la lectura puntual de `Subscription` por id del proveedor
 * es la politica de la migracion 027, D24).
 */

const TENANT_TABLES = ["Subscription", "TenantFeature"] as const;

const AMOUNT_CHECK = (column: string): string =>
  `CHECK ("${column}" BETWEEN 0 AND ${String(MAX_BILLING_AMOUNT)})`;

/** Regex de PostgreSQL (ARE) a partir de la de `@smartprop/shared`; se valida que no rompa el literal SQL. */
function pgRegex(regex: RegExp): string {
  if (regex.source.includes("'")) throw new Error(`Regex no apta para SQL: ${regex.source}`);
  return regex.source;
}

/** Como `sqlList`, pero admite el punto de las claves de feature (`metrics.segmented`); mismo rechazo de todo lo demas. */
function featureList(values: readonly string[]): string {
  return values
    .map((value) => {
      if (!/^[a-z0-9_.]+$/i.test(value))
        throw new Error(`Valor de enum no apto para SQL: ${value}`);
      return `'${value}'`;
    })
    .join(", ");
}

export const migration: Migration = {
  name: "026-plans-subscriptions-features",
  async up(run) {
    await run(`
      CREATE TABLE "Plan" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "slug" text NOT NULL,
        "name" text NOT NULL,
        "features" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "priceAmount" integer NOT NULL,
        "currency" text NOT NULL DEFAULT 'ARS',
        "billingCycle" text NOT NULL DEFAULT 'monthly',
        "isSellable" boolean NOT NULL DEFAULT false,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Plan_slug_key" UNIQUE ("slug"),
        CONSTRAINT "Plan_slug_check" CHECK ("slug" IN (${sqlList(PLAN_SLUGS)})),
        CONSTRAINT "Plan_name_check" CHECK (char_length(btrim("name")) BETWEEN 1 AND 40),
        CONSTRAINT "Plan_features_check" CHECK (jsonb_typeof("features") = 'array'),
        CONSTRAINT "Plan_priceAmount_check" ${AMOUNT_CHECK("priceAmount")},
        CONSTRAINT "Plan_currency_check" CHECK ("currency" IN (${sqlList(BILLING_CURRENCIES)})),
        CONSTRAINT "Plan_billingCycle_check" CHECK ("billingCycle" IN (${sqlList(BILLING_CYCLES)}))
      );

      CREATE TABLE "Subscription" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "planId" uuid NOT NULL REFERENCES "Plan" ("id"),
        "status" text NOT NULL DEFAULT 'active',
        "featuresSnapshot" jsonb NOT NULL,
        "priceSnapshot" integer NOT NULL,
        "currency" text NOT NULL DEFAULT 'ARS',
        "billingCycle" text NOT NULL DEFAULT 'monthly',
        "currentPeriodEnd" date,
        "paymentProvider" text NOT NULL DEFAULT 'mercadopago',
        "providerSubscriptionId" text,
        "pendingPlanId" uuid REFERENCES "Plan" ("id"),
        "pendingProviderSubscriptionId" text,
        "pendingPriceSnapshot" integer,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Subscription_id_tenantId_key" UNIQUE ("id", "tenantId"),
        -- Una suscripcion vigente por tenant (modelo-datos E01).
        CONSTRAINT "Subscription_tenantId_key" UNIQUE ("tenantId"),
        CONSTRAINT "Subscription_status_check" CHECK ("status" IN (${sqlList(SUBSCRIPTION_STATUSES)})),
        CONSTRAINT "Subscription_featuresSnapshot_check" CHECK (jsonb_typeof("featuresSnapshot") = 'object'),
        CONSTRAINT "Subscription_priceSnapshot_check" ${AMOUNT_CHECK("priceSnapshot")},
        CONSTRAINT "Subscription_currency_check" CHECK ("currency" IN (${sqlList(BILLING_CURRENCIES)})),
        CONSTRAINT "Subscription_billingCycle_check" CHECK ("billingCycle" IN (${sqlList(BILLING_CYCLES)})),
        CONSTRAINT "Subscription_paymentProvider_check"
          CHECK ("paymentProvider" IN (${sqlList(PAYMENT_PROVIDERS)})),
        CONSTRAINT "Subscription_providerSubscriptionId_check"
          CHECK ("providerSubscriptionId" IS NULL OR "providerSubscriptionId" ~ '${pgRegex(PROVIDER_ID_REGEX)}'),
        CONSTRAINT "Subscription_pendingProviderSubscriptionId_check"
          CHECK ("pendingProviderSubscriptionId" IS NULL OR "pendingProviderSubscriptionId" ~ '${pgRegex(PROVIDER_ID_REGEX)}'),
        -- El cambio pendiente es un par: plan y suscripcion del proveedor que lo cobra.
        CONSTRAINT "Subscription_pending_pair_check"
          CHECK (("pendingPlanId" IS NULL) = ("pendingProviderSubscriptionId" IS NULL)),
        -- El precio del cambio pendiente lo FIJA el checkout (no el Plan.priceAmount vigente al cobrar): el monto que se
        -- espera en el primer pago es este.
        CONSTRAINT "Subscription_pendingPriceSnapshot_check"
          CHECK (("pendingPlanId" IS NULL) = ("pendingPriceSnapshot" IS NULL)
                 AND ("pendingPriceSnapshot" IS NULL OR "pendingPriceSnapshot" BETWEEN 0 AND ${String(MAX_BILLING_AMOUNT)}))
      );
      -- El id del proveedor identifica la suscripcion de punta a punta (webhook, conciliacion): unico y parcial.
      CREATE UNIQUE INDEX "Subscription_provider_key"
        ON "Subscription" ("paymentProvider", "providerSubscriptionId") WHERE "providerSubscriptionId" IS NOT NULL;
      CREATE UNIQUE INDEX "Subscription_pendingProvider_key"
        ON "Subscription" ("paymentProvider", "pendingProviderSubscriptionId")
        WHERE "pendingProviderSubscriptionId" IS NOT NULL;
      -- El job diario del ciclo (M8-04) recorre por vencimiento dentro de cada tenant.
      CREATE INDEX "Subscription_tenantId_currentPeriodEnd_idx" ON "Subscription" ("tenantId", "currentPeriodEnd");

      CREATE TABLE "TenantFeature" (
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "featureKey" text NOT NULL,
        "enabled" boolean NOT NULL DEFAULT true,
        "source" text NOT NULL,
        "config" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("tenantId", "featureKey"),
        CONSTRAINT "TenantFeature_featureKey_check" CHECK ("featureKey" IN (${featureList(FEATURE_KEYS)})),
        CONSTRAINT "TenantFeature_source_check" CHECK ("source" IN (${sqlList(TENANT_FEATURE_SOURCES)})),
        CONSTRAINT "TenantFeature_config_check" CHECK (jsonb_typeof("config") = 'object')
      );
    `);

    // Privilegios minimos y explicitos. `Plan`: solo lectura (catalogo global). `Subscription`: alta (checkout) y
    // actualizacion (pagos, cambio de plan), nunca borrado. `TenantFeature`: solo lectura para `app`.
    await run(`
      GRANT SELECT ON "Plan" TO app;
      GRANT SELECT, INSERT, UPDATE ON "Subscription" TO app;
      GRANT SELECT ON "TenantFeature" TO app;
    `);

    for (const table of TENANT_TABLES) {
      await run(tenantIsolationPolicy(table));
      // D20: el backoffice lee suscripciones y features de todos los tenants (nunca datos personales).
      await run(`
        CREATE POLICY superadmin_read ON "${table}" FOR SELECT USING (${ROLE_EXPR} = 'superadmin');
      `);
    }
  },

  async down(run) {
    for (const table of ["TenantFeature", "Subscription", "Plan"]) {
      await run(`DROP TABLE IF EXISTS "${table}";`);
    }
  },
};
