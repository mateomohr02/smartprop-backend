import {
  BILLING_CURRENCIES,
  MAX_BILLING_AMOUNT,
  PAYMENT_PROVIDERS,
  PAYMENT_STATUSES,
  PROVIDER_ID_REGEX,
} from "@smartprop/shared";
import { ROLE_EXPR, tenantIsolationPolicy } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * Pagos y lectura puntual de `Subscription` para el webhook (M8-02; docs/modelo-datos.md E01, D20 y D24).
 *
 * - `Payment`: registro contable de un cobro. `UNIQUE (provider, providerPaymentId)` es la idempotencia de los webhooks
 *   de Mercado Pago (FUN-10). `appliedKey` guarda la clave de idempotencia del ultimo estado aplicado
 *   (`paymentApplyIdempotencyKey`): un mismo (pago, estado) se aplica UNA sola vez aunque el webhook llegue repetido o
 *   la conciliacion lo vuelva a ver. Sin datos del pagador ni de la tarjeta (los tiene Mercado Pago).
 *   FK compuesta `(subscriptionId, tenantId)`: un pago de A no puede colgar de la suscripcion de B (23503).
 *   `app`: SELECT, INSERT, UPDATE (el estado del pago evoluciona: pendiente -> aprobado -> reembolsado); nunca DELETE
 *   (registro contable, retencion permanente).
 * - Ampliacion de D20 (D24, aprobada el 2026-11-14): el webhook de Mercado Pago no trae tenant. El rol `system` puede
 *   LEER `Subscription` SOLO por el id de la suscripcion en el proveedor: la politica `system_provider_lookup` exige
 *   `app.role = 'system'` Y un `app.provider_subscription_id` fijado por el helper de contexto (nunca por un dato del
 *   request) Y que la fila lo tenga como `providerSubscriptionId` (o como `pendingProviderSubscriptionId`, el cambio de
 *   plan aun sin cobrar). Sin esa variable la politica no devuelve filas: falla cerrada. Cada columna es unica por
 *   proveedor (indices de la 026) y los ids los emite Mercado Pago: en la practica devuelve una fila; el repositorio del
 *   webhook exige EXACTAMENTE una y trata cualquier otro resultado como anomalia (sin cambios de estado).
 *   NO se crea ninguna funcion SECURITY DEFINER (siguen siendo las cinco de D20 ampliada). RLS no distingue columnas por
 *   contexto: el repositorio de esa lectura (`subscription-lookup.repository.ts`) selecciona solo `id` y `tenantId`,
 *   y una prueba lo verifica. Apenas se conoce el tenant, todo sigue con `SET LOCAL app.tenant_id` y RLS.
 *
 * Aislamiento: `Payment` lleva `tenantId NOT NULL`, indices que empiezan por `tenantId` y RLS `ENABLE` + `FORCE` con
 * `tenantIsolationPolicy()`; el superadmin la lee (D20), nunca la escribe.
 */

const PROVIDER_VAR = `NULLIF(current_setting('app.provider_subscription_id', true), '')`;

function pgRegex(regex: RegExp): string {
  if (regex.source.includes("'")) throw new Error(`Regex no apta para SQL: ${regex.source}`);
  return regex.source;
}

export const migration: Migration = {
  name: "027-payment-and-subscription-lookup",
  async up(run) {
    await run(`
      CREATE TABLE "Payment" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "subscriptionId" uuid NOT NULL,
        "provider" text NOT NULL DEFAULT 'mercadopago',
        "providerPaymentId" text NOT NULL,
        "status" text NOT NULL,
        "amount" integer NOT NULL,
        "currency" text NOT NULL DEFAULT 'ARS',
        "appliedKey" text NOT NULL,
        "paidAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Payment_id_tenantId_key" UNIQUE ("id", "tenantId"),
        CONSTRAINT "Payment_subscription_fkey" FOREIGN KEY ("subscriptionId", "tenantId")
          REFERENCES "Subscription" ("id", "tenantId") ON DELETE RESTRICT,
        -- Idempotencia de los webhooks y de la conciliacion (FUN-10): un pago del proveedor, una fila.
        CONSTRAINT "Payment_provider_providerPaymentId_key" UNIQUE ("provider", "providerPaymentId"),
        CONSTRAINT "Payment_provider_check" CHECK ("provider" IN (${sqlList(PAYMENT_PROVIDERS)})),
        CONSTRAINT "Payment_providerPaymentId_check" CHECK ("providerPaymentId" ~ '${pgRegex(PROVIDER_ID_REGEX)}'),
        CONSTRAINT "Payment_status_check" CHECK ("status" IN (${sqlList(PAYMENT_STATUSES)})),
        CONSTRAINT "Payment_amount_check" CHECK ("amount" BETWEEN 0 AND ${String(MAX_BILLING_AMOUNT)}),
        CONSTRAINT "Payment_currency_check" CHECK ("currency" IN (${sqlList(BILLING_CURRENCIES)})),
        CONSTRAINT "Payment_appliedKey_check" CHECK (char_length("appliedKey") BETWEEN 1 AND 200)
      );
      -- Historial de P8: mas nuevo primero, por tenant.
      CREATE INDEX "Payment_tenantId_createdAt_idx" ON "Payment" ("tenantId", "createdAt" DESC);
      CREATE INDEX "Payment_tenantId_subscriptionId_idx" ON "Payment" ("tenantId", "subscriptionId");

      GRANT SELECT, INSERT, UPDATE ON "Payment" TO app;
    `);
    await run(tenantIsolationPolicy("Payment"));
    await run(`
      CREATE POLICY superadmin_read ON "Payment" FOR SELECT USING (${ROLE_EXPR} = 'superadmin');

      -- D24: lectura puntual de Subscription por el id del proveedor (webhook de Mercado Pago).
      CREATE POLICY system_provider_lookup ON "Subscription" FOR SELECT
        USING (
          ${ROLE_EXPR} = 'system'
          AND ${PROVIDER_VAR} IS NOT NULL
          AND (
            "providerSubscriptionId" = ${PROVIDER_VAR}
            OR "pendingProviderSubscriptionId" = ${PROVIDER_VAR}
          )
        );
    `);
  },

  async down(run) {
    await run(`
      DROP POLICY IF EXISTS system_provider_lookup ON "Subscription";
      DROP TABLE IF EXISTS "Payment";
    `);
  },
};
