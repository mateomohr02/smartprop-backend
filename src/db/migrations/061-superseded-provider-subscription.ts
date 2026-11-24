import { PROVIDER_ID_REGEX } from "@smartprop/shared";
import { type Migration } from "../sql.js";

/**
 * D43.5 (expand) · memoria de la preaprobacion vigente que la API CANCELO porque la del cambio programado quedo autorizada.
 *
 * Cuando Mercado Pago confirma esa baja manda un webhook `cancelled` de la vigente. Sin esta marca la API lo tomaba por una baja
 * hecha por Mercado Pago (cuotas rechazadas o el titular, D43.7): marcaba `providerCancelledAt`, avisaba al equipo con una falsa
 * `BillingProviderSubscriptionCancelled` y bloqueaba la sincronizacion del monto. `supersededProviderSubscriptionId` guarda el id
 * ANTES de pedir la cancelacion (asi el eco, llegue antes o despues de que la fila apunte a la preaprobacion nueva, no marca nada).
 * Tambien permite saber que la vigente ya no cobra: si despues se cancela la nueva y no queda ninguna activa, se avisa al equipo
 * (`BillingNoActiveProviderSubscription`); la API no rearma el cobro (no esta en D43).
 */
export const migration: Migration = {
  name: "061-superseded-provider-subscription",
  async up(run) {
    await run(`
      ALTER TABLE "Subscription" ADD COLUMN "supersededProviderSubscriptionId" text;
      ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_supersededProviderSubscriptionId_check"
        CHECK ("supersededProviderSubscriptionId" IS NULL
               OR "supersededProviderSubscriptionId" ~ '${PROVIDER_ID_REGEX.source}');
    `);
  },

  async down(run) {
    await run(
      `ALTER TABLE "Subscription" DROP COLUMN IF EXISTS "supersededProviderSubscriptionId";`,
    );
  },
};
