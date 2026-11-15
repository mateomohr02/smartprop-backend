import { ROLE_EXPR } from "../rls.js";
import { type Migration } from "../sql.js";

/**
 * RLS de `CommercialInquiry` (M10-02, revision de seguridad). La tabla sigue siendo GLOBAL (sin `tenantId`), pero un contexto de
 * TENANT no tiene que ver ni una fila aunque un modulo se equivoque: `ENABLE` + `FORCE ROW LEVEL SECURITY` y politicas por `app.role`
 * (falla cerrado: sin rol, o con un tenant plano, 0 filas):
 *  - SELECT: `system` (aviso por email y retencion) y `superadmin` (backoffice);
 *  - INSERT: solo `system` (la API abre ese contexto al guardar la consulta y encolar el aviso);
 *  - UPDATE: `system` y `superadmin` (el trigger `commercial_inquiry_guard` y los GRANT por columna de la 040 siguen decidiendo que
 *    puede cambiar cada uno).
 * No hay politica de DELETE (ademas el rol `app` no tiene el privilegio). Los roles `migrator` (BYPASSRLS) siguen sembrando y limpiando.
 * La 040 y la 041 ya estan aplicadas: esta migracion es aparte.
 */
const IN_BACKOFFICE_OR_SYSTEM = `${ROLE_EXPR} IN ('system', 'superadmin')`;

export const migration: Migration = {
  name: "042-commercial-inquiry-rls",
  async up(run) {
    await run(`
      ALTER TABLE "CommercialInquiry" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "CommercialInquiry" FORCE ROW LEVEL SECURITY;
      CREATE POLICY commercial_select ON "CommercialInquiry" FOR SELECT
        USING (${IN_BACKOFFICE_OR_SYSTEM});
      CREATE POLICY commercial_insert ON "CommercialInquiry" FOR INSERT
        WITH CHECK (${ROLE_EXPR} = 'system');
      CREATE POLICY commercial_update ON "CommercialInquiry" FOR UPDATE
        USING (${IN_BACKOFFICE_OR_SYSTEM})
        WITH CHECK (${IN_BACKOFFICE_OR_SYSTEM});
    `);
  },

  async down(run) {
    await run(`
      DROP POLICY IF EXISTS commercial_update ON "CommercialInquiry";
      DROP POLICY IF EXISTS commercial_insert ON "CommercialInquiry";
      DROP POLICY IF EXISTS commercial_select ON "CommercialInquiry";
      ALTER TABLE "CommercialInquiry" NO FORCE ROW LEVEL SECURITY;
      ALTER TABLE "CommercialInquiry" DISABLE ROW LEVEL SECURITY;
    `);
  },
};
