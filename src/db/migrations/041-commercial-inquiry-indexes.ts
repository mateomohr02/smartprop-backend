import { type Migration } from "../sql.js";

/**
 * Indices de `CommercialInquiry` (M10-02): la lista del backoffice (por estado y fecha, sin recorrer la tabla) y el job de retencion
 * (consultas viejas sin anonimizar). No cambian privilegios ni datos.
 */
export const migration: Migration = {
  name: "041-commercial-inquiry-indexes",
  async up(run) {
    await run(`
      CREATE INDEX "CommercialInquiry_createdAt_idx" ON "CommercialInquiry" ("createdAt" DESC, "id");
      CREATE INDEX "CommercialInquiry_state_idx" ON "CommercialInquiry" ("archivedAt", "readAt", "createdAt" DESC);
      CREATE INDEX "CommercialInquiry_retention_idx" ON "CommercialInquiry" ("createdAt") WHERE "anonymizedAt" IS NULL;
    `);
  },

  async down(run) {
    await run(`
      DROP INDEX IF EXISTS "CommercialInquiry_retention_idx";
      DROP INDEX IF EXISTS "CommercialInquiry_state_idx";
      DROP INDEX IF EXISTS "CommercialInquiry_createdAt_idx";
    `);
  },
};
