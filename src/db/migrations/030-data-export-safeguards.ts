import { AUDIT_TENANT_EXPR, ROLE_EXPR } from "../rls.js";
import type { Migration } from "../sql.js";

/**
 * Salvaguardas de la exportacion de datos por el superadmin (D25; ampliacion acotada de D20). Migracion NUEVA sobre la 028 y la
 * 029 (nunca se reescribe una migracion que pudo aplicarse).
 *
 *  - `DataExport."downloadCount"`: descargas ya entregadas (0 a 3 por pedido).
 *  - `DataExport."fileDeletedAt"`: cuando se confirmo el borrado del archivo de un pedido fallido o colgado (el cron lo reintenta
 *    mientras sea nulo).
 *  - Un pedido activo por tenant: indice unico parcial sobre los pedidos `requested`, `processing` o `ready` con descargas
 *    disponibles. Sin esto, dos solicitudes simultaneas crearian dos pedidos.
 *  - El superadmin ACTUALIZA un pedido solo para contar una descarga: politica `superadmin_audit_update` (solo con
 *    `app.audit_tenant_id` = el tenant del pedido) + el disparador `DataExport_superadmin_guard`, que le deja cambiar UNICAMENTE
 *    `downloadCount` (+1) y `updatedAt`, y solo en un pedido `ready`. Ninguna otra columna ni tabla del tenant se vuelve
 *    escribible por el superadmin.
 *  - El aviso a SmartProp (`admin_alert`) de cada solicitud y descarga es un job DEL TENANT exportado: la politica de insercion
 *    de `OutboxJob` del superadmin admite `export` y `admin_alert`, siempre con `tenantId = app.audit_tenant_id`.
 * Ninguna funcion `SECURITY DEFINER` nueva.
 */
const MAX_DOWNLOADS = 3;

export const migration: Migration = {
  name: "030-data-export-safeguards",
  async up(run) {
    await run(`
      ALTER TABLE "DataExport"
        ADD COLUMN "downloadCount" integer NOT NULL DEFAULT 0,
        ADD COLUMN "fileDeletedAt" timestamptz,
        ADD CONSTRAINT "DataExport_downloadCount_check"
          CHECK ("downloadCount" BETWEEN 0 AND ${MAX_DOWNLOADS});

      CREATE UNIQUE INDEX "DataExport_one_active_per_tenant_idx" ON "DataExport" ("tenantId")
        WHERE "status" IN ('requested', 'processing', 'ready')
          AND "downloadCount" < ${MAX_DOWNLOADS};
      CREATE INDEX "DataExport_tenantId_cleanup_idx" ON "DataExport" ("tenantId", "requestedAt")
        WHERE "fileDeletedAt" IS NULL AND "status" IN ('failed', 'requested', 'processing');

      CREATE FUNCTION data_export_superadmin_guard() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        BEGIN
          IF COALESCE(current_setting('app.role', true), '') = 'superadmin' THEN
            IF OLD."status" <> 'ready'
               OR NEW."downloadCount" <> OLD."downloadCount" + 1
               OR ROW(NEW."id", NEW."tenantId", NEW."status", NEW."datasets", NEW."format", NEW."requestedByRole",
                      NEW."requestedAt", NEW."readyAt", NEW."expiresAt", NEW."storageKey", NEW."fileDeletedAt",
                      NEW."createdAt")
                  IS DISTINCT FROM
                  ROW(OLD."id", OLD."tenantId", OLD."status", OLD."datasets", OLD."format", OLD."requestedByRole",
                      OLD."requestedAt", OLD."readyAt", OLD."expiresAt", OLD."storageKey", OLD."fileDeletedAt",
                      OLD."createdAt") THEN
              RAISE EXCEPTION 'el superadmin solo cuenta una descarga de un pedido listo'
                USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'DataExport_superadmin_guard';
            END IF;
          END IF;
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER "DataExport_superadmin_guard" BEFORE UPDATE ON "DataExport"
        FOR EACH ROW EXECUTE FUNCTION data_export_superadmin_guard();

      CREATE POLICY superadmin_audit_update ON "DataExport" FOR UPDATE
        USING (${ROLE_EXPR} = 'superadmin' AND "tenantId" = ${AUDIT_TENANT_EXPR})
        WITH CHECK (${ROLE_EXPR} = 'superadmin' AND "tenantId" = ${AUDIT_TENANT_EXPR});

      DROP POLICY IF EXISTS superadmin_export_insert ON "OutboxJob";
      CREATE POLICY superadmin_export_insert ON "OutboxJob" FOR INSERT
        WITH CHECK (
          ${ROLE_EXPR} = 'superadmin' AND "type" IN ('export', 'admin_alert')
          AND "tenantId" = ${AUDIT_TENANT_EXPR}
        );
    `);
  },

  async down(run) {
    await run(`
      DROP POLICY IF EXISTS superadmin_export_insert ON "OutboxJob";
      CREATE POLICY superadmin_export_insert ON "OutboxJob" FOR INSERT
        WITH CHECK (
          ${ROLE_EXPR} = 'superadmin' AND "type" = 'export' AND "tenantId" = ${AUDIT_TENANT_EXPR}
        );
      DROP POLICY IF EXISTS superadmin_audit_update ON "DataExport";
      DROP TRIGGER IF EXISTS "DataExport_superadmin_guard" ON "DataExport";
      DROP FUNCTION IF EXISTS data_export_superadmin_guard();
      DROP INDEX IF EXISTS "DataExport_tenantId_cleanup_idx";
      DROP INDEX IF EXISTS "DataExport_one_active_per_tenant_idx";
      ALTER TABLE "DataExport" DROP CONSTRAINT IF EXISTS "DataExport_downloadCount_check";
      ALTER TABLE "DataExport" DROP COLUMN IF EXISTS "fileDeletedAt", DROP COLUMN IF EXISTS "downloadCount";
    `);
  },
};
