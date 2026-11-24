import { MAX_BILLING_AMOUNT } from "@smartprop/shared";
import { type Migration } from "../sql.js";

/**
 * D43.5 (expand; ninguna columna ni valor existente cambia): ventana de gracia del monto de la preaprobacion.
 *
 * Tras un upgrade el monto de la preaprobacion se empuja a Mercado Pago con `PUT /preapproval/{id}` (marca
 * `providerAmountTarget`, reintentable). Si ese PUT no logra aplicarse (rechazo definitivo, preaprobacion pausada o cancelada,
 * caida larga), Mercado Pago sigue cobrando el monto VIEJO mientras `priceSnapshot` ya es el nuevo: sin esta ventana, ese cobro
 * legitimo se retenia como `amount_mismatch` y el tenant pasaba a mora aunque habia pagado.
 *
 * - `providerAmountPrevious`: el monto con que la preaprobacion se cobraba ANTES de la marca. Mientras `providerAmountTarget` no
 *   sea nulo (marca activa), la API acepta como valido un pago `sub:` por `priceSnapshot` O por este monto. Sin marca no vale.
 * - `providerAmountTargetSince`: desde cuando esta puesta la marca (la API alerta si lleva demasiado tiempo sin sincronizar).
 * Ambas solo existen junto a la marca (CHECK); las filas anteriores a esta migracion quedan en nulo.
 */
export const migration: Migration = {
  name: "056-provider-amount-previous",
  async up(run) {
    await run(`
      ALTER TABLE "Subscription" ADD COLUMN "providerAmountPrevious" integer;
      ALTER TABLE "Subscription" ADD COLUMN "providerAmountTargetSince" timestamptz;
      ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_providerAmountPrevious_check"
        CHECK ("providerAmountPrevious" IS NULL
               OR ("providerAmountPrevious" BETWEEN 1 AND ${String(MAX_BILLING_AMOUNT)}
                   AND "providerAmountTarget" IS NOT NULL));
      ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_providerAmountTargetSince_check"
        CHECK ("providerAmountTargetSince" IS NULL OR "providerAmountTarget" IS NOT NULL);
    `);
  },

  async down(run) {
    await run(`
      ALTER TABLE "Subscription" DROP COLUMN IF EXISTS "providerAmountTargetSince";
      ALTER TABLE "Subscription" DROP COLUMN IF EXISTS "providerAmountPrevious";
    `);
  },
};
