import { ROLE_EXPR } from "../rls.js";
import type { Migration } from "../sql.js";

/**
 * B3 del backoffice (M9-02; D15, D17, D20, L08): resolver errores del `ErrorLog` y reintentar envios fallidos del
 * `OutboxJob`. SIN funciones `SECURITY DEFINER`.
 *
 * - `ErrorLog`: el superadmin ya lo LEIA (007). Gana UPDATE, acotado por un trigger a `status` (y `updatedAt`): no puede
 *   editar mensaje, stack, conteo ni tenant. Si el error vuelve a ocurrir, el registro lo reabre solo (D17).
 * - `OutboxJob`: el superadmin gana UPDATE SOLO de la transicion `failed` -> `pending` (la politica lo exige en USING y en
 *   WITH CHECK), sobre jobs con y sin tenant, y un trigger limita las columnas a `status`, `attempts`, `nextRunAt` y
 *   `updatedAt` (reintenta con la cuenta de intentos en cero; no edita `payload`, `idempotencyKey` ni `lastError`).
 *   El backoffice no LEE payloads: el DTO de la lista no los incluye.
 * Toda accion deja `AuditLog` con la nota (en la capa de servicio). Los contextos `system` y de tenant no cambian: el
 *   trigger solo restringe a `app.role = 'superadmin'`.
 */
function limitColumnsFunction(): string {
  return `
    CREATE OR REPLACE FUNCTION admin_limit_columns() RETURNS trigger
      LANGUAGE plpgsql
      SET search_path = pg_catalog, pg_temp
      AS $fn$
      DECLARE
        allowed text[] := TG_ARGV[0]::text[];
      BEGIN
        IF COALESCE(current_setting('app.role', true), '') = 'superadmin'
           AND (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed) THEN
          RAISE EXCEPTION 'el superadmin no puede modificar estas columnas de %', TG_TABLE_NAME
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN NEW;
      END
      $fn$;
  `;
}

export const migration: Migration = {
  name: "034-admin-errors-outbox",
  async up(run) {
    await run(limitColumnsFunction());
    await run(`
      CREATE POLICY superadmin_update ON "ErrorLog" FOR UPDATE
        USING (${ROLE_EXPR} = 'superadmin') WITH CHECK (${ROLE_EXPR} = 'superadmin');
      CREATE TRIGGER errorlog_admin_columns BEFORE UPDATE ON "ErrorLog"
        FOR EACH ROW EXECUTE FUNCTION admin_limit_columns('{status,updatedAt}');

      CREATE POLICY superadmin_retry ON "OutboxJob" FOR UPDATE
        USING (${ROLE_EXPR} = 'superadmin' AND "status" = 'failed')
        WITH CHECK (${ROLE_EXPR} = 'superadmin' AND "status" = 'pending');
      CREATE TRIGGER outbox_admin_columns BEFORE UPDATE ON "OutboxJob"
        FOR EACH ROW EXECUTE FUNCTION admin_limit_columns('{status,attempts,nextRunAt,updatedAt}');
    `);
  },

  async down(run) {
    await run(`
      DROP TRIGGER IF EXISTS outbox_admin_columns ON "OutboxJob";
      DROP POLICY IF EXISTS superadmin_retry ON "OutboxJob";
      DROP TRIGGER IF EXISTS errorlog_admin_columns ON "ErrorLog";
      DROP POLICY IF EXISTS superadmin_update ON "ErrorLog";
      DROP FUNCTION IF EXISTS admin_limit_columns();
    `);
  },
};
