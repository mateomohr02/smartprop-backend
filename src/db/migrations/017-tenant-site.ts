import { ROLE_EXPR, tenantIsolationPolicy } from "../rls.js";
import type { Migration } from "../sql.js";

/**
 * `TenantSite` (M4-02; docs/modelo-datos.md §4.1, D1, D1.7, D20): la configuracion del sitio de cada
 * inmobiliaria. Una fila por tenant (la PK es `tenantId`). `draftConfig` y `publishedConfig` guardan un
 * `TenantSite` de `packages/shared` (la API lo valida al leer; la base solo exige que sea un objeto JSON).
 *
 * Aislamiento (smartprop-aislamiento):
 * - Tabla de tenant: `tenantId NOT NULL` (es la PK), indice compuesto por `tenantId` y RLS
 *   `ENABLE` + `FORCE` con la receta compartida `tenantIsolationPolicy()` en esta misma migracion.
 * - Superadmin: SOLO lectura (`superadmin_read`, D20 incluye `TenantSite` entre las tablas del backoffice).
 *   `system` no tiene politica (D20: solo lista `Tenant` y `Subscription`).
 * - Privilegios del rol `app`: SOLO `SELECT`. La configuracion la edita unicamente el superadmin (D1.7) y
 *   ese editor llega en M9, que sumara con su propia migracion las politicas y privilegios de escritura
 *   (*expand*). Hasta entonces la config se carga con el script `db:seed:site` (rol `migrator`, que no
 *   pasa por RLS y nunca lo usa la API) y en las pruebas. Un tenant plano ni siquiera puede escribirla.
 *
 * Decisiones propias (ver el reporte de M4-02):
 * - `publishedAt`: cuando se publico la version vigente. Alimenta `lastModified` de las paginas estaticas
 *   del sitemap sin que un borrador movido (`updatedAt`) lo cambie. Va junto con `publishedVersion`.
 * - `publishedVersion = 0` y `publishedConfig` nulo significan "nunca se publico": el sitio responde 404.
 * - Sin tabla de versiones todavia (`TenantSiteVersion`, M9): el rollback y el historial no existen aun.
 */
export const migration: Migration = {
  name: "017-tenant-site",
  async up(run) {
    await run(`
      CREATE TABLE "TenantSite" (
        "tenantId" uuid PRIMARY KEY REFERENCES "Tenant" ("id"),
        "draftConfig" jsonb,
        "publishedConfig" jsonb,
        "publishedVersion" integer NOT NULL DEFAULT 0,
        "publishedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "TenantSite_draftConfig_check"
          CHECK ("draftConfig" IS NULL OR jsonb_typeof("draftConfig") = 'object'),
        CONSTRAINT "TenantSite_publishedConfig_check"
          CHECK ("publishedConfig" IS NULL OR jsonb_typeof("publishedConfig") = 'object'),
        CONSTRAINT "TenantSite_publishedVersion_check" CHECK ("publishedVersion" >= 0),
        -- Publicado = config + version >= 1 + fecha; nunca publicado = nada de eso.
        CONSTRAINT "TenantSite_published_together_check" CHECK (
          ("publishedConfig" IS NULL) = ("publishedVersion" = 0)
          AND ("publishedConfig" IS NULL) = ("publishedAt" IS NULL)
        )
      );
      -- Regla del proyecto: toda tabla de tenant lleva un indice compuesto que empieza por tenantId (la PK sola no
      -- cuenta). Tabla de una fila por tenant: el costo es nulo.
      CREATE INDEX "TenantSite_tenantId_publishedVersion_idx" ON "TenantSite" ("tenantId", "publishedVersion");
      GRANT SELECT ON "TenantSite" TO app;
    `);
    await run(tenantIsolationPolicy("TenantSite"));
    await run(`
      CREATE POLICY superadmin_read ON "TenantSite" FOR SELECT
        USING (${ROLE_EXPR} = 'superadmin');
    `);
  },

  async down(run) {
    await run(`DROP TABLE IF EXISTS "TenantSite";`);
  },
};
