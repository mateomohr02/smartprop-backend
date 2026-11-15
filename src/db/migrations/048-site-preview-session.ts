import { tenantIsolationPolicy } from "../rls.js";
import type { Migration } from "../sql.js";

/**
 * Sesion de la vista previa del sitio (M9-02 / M9-05; L07). El borrador NO vive en la memoria de una instancia del sitio
 * (en Vercel hay varias): el canje del token crea una SESION en la API y el sitio la consulta mientras viva.
 *
 * - `sessionHash`: SHA-256 (hex) del id de sesion. El id (256 bits, credencial de corta vida) NO se guarda: quien lea la
 *   tabla no puede reconstruirlo ni usarlo.
 * - `draft`: el `PublicSitePreviewDto` calculado al canjear (configuracion del sitio ya filtrada como la publica; sin datos
 *   personales).
 * - `expiresAt`: 900 s desde el canje, sin renovacion. Las vencidas se borran al crear otra sesion del tenant y, a diario,
 *   por el cron `preview-sessions` del worker (una transaccion por tenant).
 *
 * Aislamiento: tabla de tenant (`tenantId NOT NULL`, PK que empieza por `tenantId`), RLS `ENABLE` + `FORCE` y
 * `tenant_isolation` (receta compartida) en esta migracion. El canje y la lectura corren en la transaccion de tenant de la
 * cadena publica (firma HMAC del sitio): el tenant sale de la firma. Ni el superadmin ni `system` tienen politica: nadie
 * fuera del tenant lee sesiones. El job de limpieza trabaja una transaccion por tenant.
 */
export const migration: Migration = {
  name: "048-site-preview-session",
  async up(run) {
    await run(`
      CREATE TABLE "SitePreviewSession" (
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "sessionHash" text NOT NULL,
        "draft" jsonb NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "expiresAt" timestamptz NOT NULL,
        PRIMARY KEY ("tenantId", "sessionHash"),
        CONSTRAINT "SitePreviewSession_hash_check" CHECK ("sessionHash" ~ '^[0-9a-f]{64}$'),
        CONSTRAINT "SitePreviewSession_draft_check" CHECK (jsonb_typeof("draft") = 'object'),
        CONSTRAINT "SitePreviewSession_expires_check" CHECK ("expiresAt" > "createdAt")
      );
      CREATE INDEX "SitePreviewSession_tenantId_expiresAt_idx" ON "SitePreviewSession" ("tenantId", "expiresAt");
      GRANT SELECT, INSERT, DELETE ON "SitePreviewSession" TO app;
    `);
    await run(tenantIsolationPolicy("SitePreviewSession"));
  },

  async down(run) {
    await run(`DROP TABLE IF EXISTS "SitePreviewSession";`);
  },
};
