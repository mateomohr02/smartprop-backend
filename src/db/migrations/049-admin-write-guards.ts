import { DB_ROLES } from "../roles.js";
import { type Migration } from "../sql.js";

/**
 * Cierres de escritura del backoffice (M9-02; D20, SEC-15). Triggers `BEFORE UPDATE` sin funciones `SECURITY DEFINER`.
 *
 * 1. `Invitation.role -> 'owner'`: la 047 impide INSERTAR una invitacion de titular desde la API (politica restrictiva), pero el
 *    rol `app` conserva `UPDATE` sobre `Invitation` (aceptar una invitacion escribe `acceptedAt`): sin este trigger un
 *    contexto de tenant podria llevar el `role` de una invitacion propia a `owner` con un UPDATE o con
 *    `INSERT ... ON CONFLICT DO UPDATE`. El trigger rechaza (42501) CUALQUIER cambio de `role` hacia `owner` que no haga el
 *    rol `migrator` (el script `onboard`). Aceptar la invitacion del titular no cambia `role`, asi que sigue funcionando.
 * 2. Las politicas `superadmin_update` de `TenantSite`, `OnboardingRun` y `OnboardingChecklistItem` (043 y 044) dejaban al
 *    superadmin cambiar cualquier columna, tambien `tenantId` o la PK. Se acotan con `admin_limit_columns` (046) a las
 *    columnas que el backoffice realmente escribe.
 */
const sqlText = (columns: readonly string[]): string => `'{${columns.join(",")}}'`;

const TENANT_SITE_COLUMNS = [
  "draftConfig",
  "publishedConfig",
  "publishedVersion",
  "publishedAt",
  "draftUpdatedAt",
  "draftUpdatedBy",
  "draftBasedOnVersion",
  "updatedAt",
] as const;
const ONBOARDING_RUN_COLUMNS = ["steps", "finishedAt", "updatedAt"] as const;
const CHECKLIST_COLUMNS = ["status", "note", "completedAt", "completedBy", "updatedAt"] as const;

export const migration: Migration = {
  name: "049-admin-write-guards",
  async up(run) {
    await run(`
      CREATE FUNCTION invitation_protect_owner() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        BEGIN
          IF NEW."role" = 'owner' AND OLD."role" IS DISTINCT FROM 'owner' AND current_user <> '${DB_ROLES.migrator}' THEN
            RAISE EXCEPTION 'solo el script de onboarding puede dejar una invitacion de titular'
              USING ERRCODE = 'insufficient_privilege';
          END IF;
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER invitation_protect_owner BEFORE UPDATE ON "Invitation"
        FOR EACH ROW EXECUTE FUNCTION invitation_protect_owner();

      CREATE TRIGGER tenantsite_admin_columns BEFORE UPDATE ON "TenantSite"
        FOR EACH ROW EXECUTE FUNCTION admin_limit_columns(${sqlText(TENANT_SITE_COLUMNS)});
      CREATE TRIGGER onboardingrun_admin_columns BEFORE UPDATE ON "OnboardingRun"
        FOR EACH ROW EXECUTE FUNCTION admin_limit_columns(${sqlText(ONBOARDING_RUN_COLUMNS)});
      CREATE TRIGGER checklist_admin_columns BEFORE UPDATE ON "OnboardingChecklistItem"
        FOR EACH ROW EXECUTE FUNCTION admin_limit_columns(${sqlText(CHECKLIST_COLUMNS)});
    `);
  },

  async down(run) {
    await run(`
      DROP TRIGGER IF EXISTS checklist_admin_columns ON "OnboardingChecklistItem";
      DROP TRIGGER IF EXISTS onboardingrun_admin_columns ON "OnboardingRun";
      DROP TRIGGER IF EXISTS tenantsite_admin_columns ON "TenantSite";
      DROP TRIGGER IF EXISTS invitation_protect_owner ON "Invitation";
      DROP FUNCTION IF EXISTS invitation_protect_owner();
    `);
  },
};
