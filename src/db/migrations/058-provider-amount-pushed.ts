import { type Migration } from "../sql.js";

/**
 * D43.5 (expand): montos empujados a Mercado Pago mientras la marca `providerAmountTarget` esta activa.
 *
 * Con dos upgrades seguidos y un `PUT /preapproval` en vuelo, Mercado Pago puede cobrar el monto del PRIMER PUT aunque la marca
 * ya apunte al segundo. `providerAmountPushed` guarda cada monto que la API empujo (o estaba por empujar) desde que se puso la
 * marca; junto con `providerAmountPrevious` es el conjunto estricto de montos viejos que se aceptan (con el tope de dias de
 * `PROVIDER_AMOUNT_PREVIOUS_MAX_DAYS`). Solo existe junto a la marca (CHECK), con un maximo de 16 montos; se vacia al sincronizar.
 */
export const migration: Migration = {
  name: "058-provider-amount-pushed",
  async up(run) {
    await run(`
      ALTER TABLE "Subscription" ADD COLUMN "providerAmountPushed" integer[];
      ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_providerAmountPushed_check"
        CHECK ("providerAmountPushed" IS NULL
               OR ("providerAmountTarget" IS NOT NULL AND cardinality("providerAmountPushed") <= 16));
    `);
  },

  async down(run) {
    await run(`ALTER TABLE "Subscription" DROP COLUMN IF EXISTS "providerAmountPushed";`);
  },
};
