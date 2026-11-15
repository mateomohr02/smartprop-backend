import { EXPORT_FORMATS, EXPORT_STATUSES, OUTBOX_JOB_TYPES } from "@smartprop/shared";
import { ROLE_EXPR, tenantIsolationPolicy } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * Exportacion de datos a pedido (M8-04, D24): tipo de job `export` y la tabla `DataExport`.
 *
 * - `OutboxJob.type` admite `export` (se reemplaza el CHECK: la lista sale de `OUTBOX_JOB_TYPES`, una sola fuente).
 * - `DataExport`: una fila por pedido de exportacion de UN tenant (modelo de tenant: `tenantId NOT NULL`, indice que
 *   empieza por `tenantId`, RLS `ENABLE` + `FORCE` con `tenantIsolationPolicy()` en esta misma migracion). Guarda solo
 *   metadatos tecnicos (estado, conjuntos pedidos, fechas, clave del archivo en el almacen): NUNCA el contenido ni datos
 *   personales. El archivo vive en el almacen externo y vence a los 7 dias (`expiresAt`).
 *   `app`: SELECT, INSERT, UPDATE (el worker avanza el estado dentro del contexto del tenant); nunca DELETE. El superadmin
 *   la LEE (D20: el backoffice ve el estado del pedido; el contenido solo sale por el archivo firmado) y la politica que
 *   le permite crear el pedido esta en la migracion 029.
 */

export const migration: Migration = {
  name: "028-data-export",
  async up(run) {
    await run(`
      ALTER TABLE "OutboxJob" DROP CONSTRAINT IF EXISTS "OutboxJob_type_check";
      ALTER TABLE "OutboxJob" ADD CONSTRAINT "OutboxJob_type_check"
        CHECK ("type" IN (${sqlList(OUTBOX_JOB_TYPES)}));

      CREATE TABLE "DataExport" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "status" text NOT NULL DEFAULT 'requested',
        "datasets" text[] NOT NULL,
        "format" text NOT NULL DEFAULT 'csv',
        "requestedByRole" text NOT NULL DEFAULT 'superadmin',
        "requestedAt" timestamptz NOT NULL DEFAULT now(),
        "readyAt" timestamptz,
        "expiresAt" timestamptz,
        "storageKey" text,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "DataExport_id_tenantId_key" UNIQUE ("id", "tenantId"),
        CONSTRAINT "DataExport_status_check" CHECK ("status" IN (${sqlList(EXPORT_STATUSES)})),
        CONSTRAINT "DataExport_format_check" CHECK ("format" IN (${sqlList(EXPORT_FORMATS)})),
        CONSTRAINT "DataExport_datasets_check"
          CHECK (cardinality("datasets") BETWEEN 1 AND 4
                 AND "datasets" <@ ARRAY['properties','listings','leads','posts']::text[]),
        CONSTRAINT "DataExport_requestedByRole_check" CHECK ("requestedByRole" = 'superadmin'),
        -- El archivo existe solo cuando el pedido esta listo (o ya vencio: la clave se conserva para borrarlo).
        CONSTRAINT "DataExport_ready_check"
          CHECK (("status" IN ('ready','expired')) = ("storageKey" IS NOT NULL AND "readyAt" IS NOT NULL
                                                      AND "expiresAt" IS NOT NULL)
                 OR "status" = 'failed'),
        CONSTRAINT "DataExport_storageKey_check"
          CHECK ("storageKey" IS NULL OR "storageKey" ~ '^smartprop/[0-9a-f-]{36}/exports/[0-9a-f-]{36}\\.zip$')
      );
      CREATE INDEX "DataExport_tenantId_requestedAt_idx" ON "DataExport" ("tenantId", "requestedAt" DESC);
      CREATE INDEX "DataExport_tenantId_expiresAt_idx" ON "DataExport" ("tenantId", "expiresAt")
        WHERE "status" = 'ready';

      GRANT SELECT, INSERT, UPDATE ON "DataExport" TO app;
    `);
    await run(tenantIsolationPolicy("DataExport"));
    await run(`
      CREATE POLICY superadmin_read ON "DataExport" FOR SELECT USING (${ROLE_EXPR} = 'superadmin');
    `);
  },

  async down(run) {
    await run(`
      DROP TABLE IF EXISTS "DataExport";
      DELETE FROM "OutboxJob" WHERE "type" = 'export';
      ALTER TABLE "OutboxJob" DROP CONSTRAINT IF EXISTS "OutboxJob_type_check";
      ALTER TABLE "OutboxJob" ADD CONSTRAINT "OutboxJob_type_check"
        CHECK ("type" IN ('email', 'revalidate', 'admin_alert'));
    `);
  },
};
