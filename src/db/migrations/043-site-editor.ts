import { SITE_VERSION_STATUSES } from "@smartprop/shared";
import {
  AUDIT_TENANT_EXPR,
  ROLE_EXPR,
  tenantIsolationCondition,
  tenantIsolationPolicy,
} from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/** Estados con que se GUARDA una version (el borrador vive en `TenantSite.draftConfig`, no aca). */
const STORED_VERSION_STATUSES = SITE_VERSION_STATUSES;

/**
 * Editor del `TenantSite` (M9-02; D1.7, L07, D20).
 *
 * 1. `TenantSite` pasa a ser escribible por el SUPERADMIN (la configuracion la edita solo el, D1.7):
 *    - columnas del borrador: `draftUpdatedAt`, `draftUpdatedBy` (id del superadmin, sin datos personales) y
 *      `draftBasedOnVersion` (la version publicada sobre la que se edito);
 *    - privilegios `INSERT`, `UPDATE` (nunca `DELETE`) y politicas `superadmin_insert` / `superadmin_update`;
 *    - la politica `tenant_isolation` (todos los comandos) se reemplaza por `tenant_isolation_select`: el tenant
 *      sigue LEYENDO su fila (el sitio la lee con la firma HMAC) pero ya no podria escribirla aunque el rol `app`
 *      tenga el privilegio (el privilegio es por rol, no por contexto: la politica es lo que distingue).
 * 2. `TenantSiteVersion`: historial PERMANENTE e inmutable de lo publicado (solo `INSERT` y `SELECT`). Una fila
 *    por publicacion o rollback; el rollback es una version nueva con `restoredFromVersion`. La vigente es
 *    `TenantSite.publishedVersion`.
 * 3. `SitePreviewUse`: `jti` ya canjeados de la vista previa (un solo uso). El canje lo hace el sitio con su firma
 *    HMAC (contexto de tenant); las filas vencidas se borran en el mismo canje.
 * 4. `OutboxJob`: el superadmin puede ENCOLAR un `revalidate` de UN tenant (solo ese tipo y solo con
 *    `app.audit_tenant_id` = ese tenant, como el pedido de exportacion de la 029: `withAuditTenant`), en la misma
 *    transaccion que publica; el job lleva solo etiquetas, sin datos personales.
 *
 * Aislamiento (smartprop-aislamiento): tablas nuevas con `tenantId NOT NULL`, indices que empiezan por `tenantId`,
 * RLS `ENABLE` + `FORCE` y politica `tenant_isolation*` en esta migracion. Ninguna funcion `SECURITY DEFINER`.
 */
export const migration: Migration = {
  name: "043-site-editor",
  async up(run) {
    await run(`
      ALTER TABLE "TenantSite"
        ADD COLUMN "draftUpdatedAt" timestamptz,
        ADD COLUMN "draftUpdatedBy" uuid,
        ADD COLUMN "draftBasedOnVersion" integer,
        ADD CONSTRAINT "TenantSite_draftBasedOnVersion_check" CHECK ("draftBasedOnVersion" IS NULL OR "draftBasedOnVersion" >= 0);
      GRANT INSERT, UPDATE ON "TenantSite" TO app;
      DROP POLICY tenant_isolation ON "TenantSite";
      CREATE POLICY tenant_isolation_select ON "TenantSite" FOR SELECT
        USING (${tenantIsolationCondition()});
      CREATE POLICY superadmin_insert ON "TenantSite" FOR INSERT
        WITH CHECK (${ROLE_EXPR} = 'superadmin');
      CREATE POLICY superadmin_update ON "TenantSite" FOR UPDATE
        USING (${ROLE_EXPR} = 'superadmin')
        WITH CHECK (${ROLE_EXPR} = 'superadmin');
    `);

    await run(`
      CREATE TABLE "TenantSiteVersion" (
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "version" integer NOT NULL,
        "status" text NOT NULL,
        "restoredFromVersion" integer,
        "authorId" uuid,
        "note" text,
        "config" jsonb NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "publishedAt" timestamptz NOT NULL,
        PRIMARY KEY ("tenantId", "version"),
        CONSTRAINT "TenantSiteVersion_version_check" CHECK ("version" BETWEEN 1 AND 100000),
        CONSTRAINT "TenantSiteVersion_status_check" CHECK ("status" IN (${sqlList(STORED_VERSION_STATUSES)})),
        CONSTRAINT "TenantSiteVersion_config_check" CHECK (jsonb_typeof("config") = 'object'),
        CONSTRAINT "TenantSiteVersion_note_check"
          CHECK ("note" IS NULL OR char_length("note") BETWEEN 1 AND 200),
        -- Un rollback restaura una version ANTERIOR; una publicacion normal no restaura ninguna.
        CONSTRAINT "TenantSiteVersion_restored_check" CHECK (
          ("status" = 'rolled_back') = ("restoredFromVersion" IS NOT NULL)
          AND ("restoredFromVersion" IS NULL OR "restoredFromVersion" < "version")
        )
      );
      GRANT SELECT, INSERT ON "TenantSiteVersion" TO app;
      ALTER TABLE "TenantSiteVersion" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "TenantSiteVersion" FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation_select ON "TenantSiteVersion" FOR SELECT
        USING (${tenantIsolationCondition()});
      CREATE POLICY superadmin_read ON "TenantSiteVersion" FOR SELECT
        USING (${ROLE_EXPR} = 'superadmin');
      CREATE POLICY superadmin_insert ON "TenantSiteVersion" FOR INSERT
        WITH CHECK (${ROLE_EXPR} = 'superadmin');

      CREATE TABLE "SitePreviewUse" (
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "jti" uuid NOT NULL,
        "usedAt" timestamptz NOT NULL DEFAULT now(),
        "expiresAt" timestamptz NOT NULL,
        PRIMARY KEY ("tenantId", "jti")
      );
      CREATE INDEX "SitePreviewUse_tenantId_expiresAt_idx" ON "SitePreviewUse" ("tenantId", "expiresAt");
      GRANT SELECT, INSERT, DELETE ON "SitePreviewUse" TO app;
    `);
    await run(tenantIsolationPolicy("SitePreviewUse"));

    await run(`
      CREATE POLICY superadmin_revalidate_insert ON "OutboxJob" FOR INSERT
        WITH CHECK (${ROLE_EXPR} = 'superadmin' AND "tenantId" = ${AUDIT_TENANT_EXPR} AND "type" = 'revalidate');
    `);
  },

  async down(run) {
    await run(`
      DROP POLICY IF EXISTS superadmin_revalidate_insert ON "OutboxJob";
      DROP TABLE IF EXISTS "SitePreviewUse";
      DROP TABLE IF EXISTS "TenantSiteVersion";
      DROP POLICY IF EXISTS superadmin_update ON "TenantSite";
      DROP POLICY IF EXISTS superadmin_insert ON "TenantSite";
      DROP POLICY IF EXISTS tenant_isolation_select ON "TenantSite";
      CREATE POLICY tenant_isolation ON "TenantSite"
        USING (${tenantIsolationCondition()})
        WITH CHECK (${tenantIsolationCondition()});
      REVOKE INSERT, UPDATE ON "TenantSite" FROM app;
      ALTER TABLE "TenantSite"
        DROP CONSTRAINT IF EXISTS "TenantSite_draftBasedOnVersion_check",
        DROP COLUMN IF EXISTS "draftBasedOnVersion",
        DROP COLUMN IF EXISTS "draftUpdatedBy",
        DROP COLUMN IF EXISTS "draftUpdatedAt";
    `);
  },
};
