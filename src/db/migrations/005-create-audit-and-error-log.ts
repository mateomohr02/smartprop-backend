import { ERROR_LOG_SOURCES, ERROR_LOG_STATUSES } from "../constants.js";
import { type Migration, sqlList } from "../sql.js";

export const migration: Migration = {
  name: "005-create-audit-and-error-log",
  async up(run) {
    await run(`
      -- Solo INSERT/SELECT (lo impone M1-03 con permisos). Sin updatedAt. Sin FK a User: el registro
      -- sobrevive a la baja o anonimizacion del usuario (retencion 2 anios).
      CREATE TABLE "AuditLog" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid REFERENCES "Tenant" ("id"),
        "userId" uuid,
        "entity" text NOT NULL,
        "entityId" uuid NOT NULL,
        "action" text NOT NULL,
        "before" jsonb,
        "after" jsonb,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX "AuditLog_tenantId_createdAt_idx" ON "AuditLog" ("tenantId", "createdAt" DESC);
      CREATE INDEX "AuditLog_tenantId_entity_entityId_idx" ON "AuditLog" ("tenantId", "entity", "entityId");

      -- Registro nativo de errores (arquitectura.md). Sin datos personales: mensaje y stack ya filtrados.
      CREATE TABLE "ErrorLog" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "fingerprint" text NOT NULL,
        "source" text NOT NULL,
        "errorType" text NOT NULL,
        "message" text NOT NULL,
        "stack" text,
        "route" text,
        "method" text,
        "tenantId" uuid REFERENCES "Tenant" ("id"),
        "userId" uuid,
        "browser" text,
        "release" text,
        "count" integer NOT NULL DEFAULT 1,
        "status" text NOT NULL DEFAULT 'open',
        "firstSeenAt" timestamptz NOT NULL DEFAULT now(),
        "lastSeenAt" timestamptz NOT NULL DEFAULT now(),
        "lastAlertedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "ErrorLog_fingerprint_key" UNIQUE ("fingerprint"),
        CONSTRAINT "ErrorLog_source_check" CHECK ("source" IN (${sqlList(ERROR_LOG_SOURCES)})),
        CONSTRAINT "ErrorLog_status_check" CHECK ("status" IN (${sqlList(ERROR_LOG_STATUSES)})),
        CONSTRAINT "ErrorLog_count_check" CHECK ("count" >= 1)
      );
      CREATE INDEX "ErrorLog_tenantId_lastSeenAt_idx" ON "ErrorLog" ("tenantId", "lastSeenAt" DESC);
      CREATE INDEX "ErrorLog_status_lastSeenAt_idx" ON "ErrorLog" ("status", "lastSeenAt" DESC);
    `);
  },
  async down(run) {
    await run(`
      DROP TABLE IF EXISTS "ErrorLog";
      DROP TABLE IF EXISTS "AuditLog";
    `);
  },
};
