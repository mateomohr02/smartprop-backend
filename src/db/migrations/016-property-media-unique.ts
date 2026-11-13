import type { Migration } from "../sql.js";

/**
 * M3-04b (endurecimiento tras la revision de seguridad): un mismo archivo de Cloudinary no se puede registrar
 * dos veces en el mismo inmueble. El servicio ya lo rechaza (409) con el inmueble bloqueado; esto es la segunda
 * barrera en la base. Como el CHECK de carpeta de la 015 obliga a que el `cloudinaryId` lleve el tenant y el
 * inmueble, la unicidad por (propertyId, cloudinaryId) equivale a unicidad global del archivo.
 *
 * El `up` falla si ya hay duplicados (no hay cuando la unica via de alta es el modulo `media`); se resuelven a mano.
 * No cambia RLS ni privilegios: es una restriccion sobre una tabla que ya los tiene.
 */
export const migration: Migration = {
  name: "016-property-media-unique",
  async up(run) {
    await run(`
      ALTER TABLE "PropertyMedia"
        ADD CONSTRAINT "PropertyMedia_property_cloudinaryId_key" UNIQUE ("propertyId", "cloudinaryId");
    `);
  },

  async down(run) {
    await run(`
      ALTER TABLE "PropertyMedia" DROP CONSTRAINT IF EXISTS "PropertyMedia_property_cloudinaryId_key";
    `);
  },
};
