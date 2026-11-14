import {
  CONSENT_TEXT_VERSION_MAX,
  LEAD_LOST_REASONS,
  LEAD_OPEN_STATUSES,
  LEAD_SOURCES,
  LEAD_STATUSES,
  LISTING_LOCALES,
  METRIC_PAGE_TYPES,
  PHONE_E164_REGEX,
  TRAFFIC_CHANNELS,
  TRAFFIC_PLATFORMS,
  UTM_PARAM_MAX,
} from "@smartprop/shared";
import { tenantIsolationPolicy } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * CRM, primera parte (M5-02; D6, docs/modelo-datos.md E04 y §4.3): `Contact`, `Consent` y `Lead`. La segunda
 * parte (`LeadActivity` y `Visit`) esta en la migracion 019.
 *
 * Aislamiento (smartprop-aislamiento):
 * - Las tres son tablas de tenant: `tenantId NOT NULL`, indices que empiezan por `tenantId` y RLS `ENABLE` +
 *   `FORCE` con la receta compartida `tenantIsolationPolicy()` en esta misma migracion.
 * - SIN politica ni grant para `superadmin` ni `system`, nunca (D20, SEC-11): son datos personales.
 * - Los hijos referencian a su padre con FK COMPUESTA `(parentId, tenantId)`: un `Lead` de A no puede apuntar a
 *   un `Contact`, una `Listing` ni un `User` de B aunque se conozca el UUID (23503), incluso si fallara RLS.
 *
 * Privilegios del rol `app` (minimos y explicitos; sin DELETE en ninguna: ni un contacto ni un lead se borran,
 * se anonimizan, D6, y esa escritura la suma con su propia migracion el hito que implemente la retencion):
 * - `Contact` y `Consent`: SELECT, INSERT (el contacto no se actualiza en M5; el consentimiento es un registro).
 * - `Lead`: SELECT, INSERT, UPDATE (estado, asignacion, visto).
 *
 * Decisiones propias de esta migracion (ver el reporte de M5-02):
 * - Deduplicacion (L03, FUN-03/04): dos indices unicos PARCIALES `(tenantId, emailNorm)` y `(tenantId,
 *   phoneE164)`: un mismo email en dos tenants son dos contactos; dentro del tenant, uno solo.
 * - Un solo lead ABIERTO por (contacto, publicacion) (indice unico parcial con COALESCE para la consulta
 *   general): dos consultas simultaneas de la misma persona no abren dos leads (un lead no se duplica). Al
 *   reabrir un `lost` puede chocar con uno abierto posterior: el servicio lo responde 409.
 * - `Lead.listingId` y `Lead.assignedUserId`: `ON DELETE SET NULL (col)` (solo se anula la columna: el lead
 *   sobrevive a la baja de un borrador o de un usuario). `Contact` es `RESTRICT`: no se borra con leads.
 * - `Contact.nameNorm` (columna generada con `catalog_norm`) + GIN `pg_trgm`: la busqueda `q` de P4 tolera
 *   acentos y mayusculas sin cargar el nombre en claro en otro lado.
 * - `Consent.textVersion` es un ENTERO 1..9999 (la version de `TenantSite.legal.privacy.version`): el
 *   contrato de `packages/shared` lo fija asi (el diccionario de datos decia `text`).
 * - Todos los CHECK de dominio salen de los enums de `@smartprop/shared`: una sola fuente.
 *
 * PENDIENTE (deuda anotada, no es de esta migracion): `Lead.landingPageType` y `Lead.visitorDayHash` quedan
 * nulos hasta que exista el modulo de metricas (M6): el hash diario del visitante necesita la sal diaria de la
 * ingesta de eventos y el primer `page_view` del dia; el enlace es de M6.
 */

const TENANT_TABLES = ["Contact", "Consent", "Lead"] as const;

const GRANTS: Record<(typeof TENANT_TABLES)[number], string> = {
  Contact: "SELECT, INSERT",
  Consent: "SELECT, INSERT",
  Lead: "SELECT, INSERT, UPDATE",
};

/** Regex de PostgreSQL (ARE) a partir de la de `@smartprop/shared`; se valida que no rompa el literal SQL. */
function pgRegex(regex: RegExp): string {
  if (regex.source.includes("'")) throw new Error(`Regex no apta para SQL: ${regex.source}`);
  return regex.source;
}

/** Uuid nulo para el indice de "un lead abierto por contacto y publicacion" (la consulta general no tiene `listingId`). */
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

export const migration: Migration = {
  name: "018-crm-contacts-leads",
  async up(run) {
    await run(`
      CREATE TABLE "Contact" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "name" text NOT NULL,
        "nameNorm" text GENERATED ALWAYS AS (catalog_norm("name")) STORED,
        "emailNorm" text,
        "phoneE164" text,
        "anonymizedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Contact_id_tenantId_key" UNIQUE ("id", "tenantId"),
        CONSTRAINT "Contact_name_check" CHECK (char_length(btrim("name")) BETWEEN 1 AND 120),
        CONSTRAINT "Contact_emailNorm_check"
          CHECK ("emailNorm" IS NULL OR ("emailNorm" = lower("emailNorm") AND char_length("emailNorm") <= 254)),
        CONSTRAINT "Contact_phoneE164_check"
          CHECK ("phoneE164" IS NULL OR "phoneE164" ~ '${pgRegex(PHONE_E164_REGEX)}'),
        -- Al menos email o telefono (modelo-datos §4.3), salvo un contacto ya anonimizado (RN-08).
        CONSTRAINT "Contact_email_or_phone_check"
          CHECK ("anonymizedAt" IS NOT NULL OR "emailNorm" IS NOT NULL OR "phoneE164" IS NOT NULL)
      );
      -- Deduplicacion por tenant (L03): un contacto por email y uno por telefono, dentro de cada inmobiliaria.
      CREATE UNIQUE INDEX "Contact_tenant_emailNorm_key" ON "Contact" ("tenantId", "emailNorm")
        WHERE "emailNorm" IS NOT NULL;
      CREATE UNIQUE INDEX "Contact_tenant_phoneE164_key" ON "Contact" ("tenantId", "phoneE164")
        WHERE "phoneE164" IS NOT NULL;
      CREATE INDEX "Contact_tenantId_createdAt_idx" ON "Contact" ("tenantId", "createdAt" DESC);
      -- Busqueda por nombre del panel (unaccent + pg_trgm). RLS filtra por tenant antes del recorrido.
      CREATE INDEX "Contact_nameNorm_trgm_idx" ON "Contact" USING gin ("nameNorm" gin_trgm_ops);

      CREATE TABLE "Consent" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "contactId" uuid NOT NULL,
        "textVersion" integer NOT NULL,
        "acceptedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Consent_contact_fkey" FOREIGN KEY ("contactId", "tenantId")
          REFERENCES "Contact" ("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "Consent_textVersion_check"
          CHECK ("textVersion" BETWEEN 1 AND ${String(CONSENT_TEXT_VERSION_MAX)})
      );
      CREATE INDEX "Consent_tenantId_contactId_idx" ON "Consent" ("tenantId", "contactId", "acceptedAt" DESC);

      CREATE TABLE "Lead" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "contactId" uuid NOT NULL,
        "listingId" uuid,
        "assignedUserId" uuid,
        "status" text NOT NULL DEFAULT 'new',
        "lostReason" text,
        "source" text NOT NULL,
        "channel" text,
        "platform" text,
        "campaign" text,
        "landingPageType" text,
        "locale" text,
        "visitorDayHash" text,
        "seenAt" timestamptz,
        "firstResponseAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Lead_id_tenantId_key" UNIQUE ("id", "tenantId"),
        CONSTRAINT "Lead_contact_fkey" FOREIGN KEY ("contactId", "tenantId")
          REFERENCES "Contact" ("id", "tenantId") ON DELETE RESTRICT,
        -- La publicacion de interes: si un borrador se elimina, el lead sobrevive sin ella.
        CONSTRAINT "Lead_listing_fkey" FOREIGN KEY ("listingId", "tenantId")
          REFERENCES "Listing" ("id", "tenantId") ON DELETE SET NULL ("listingId"),
        -- El agente es de la misma inmobiliaria; si el usuario se elimina, solo se anula la asignacion.
        CONSTRAINT "Lead_assignedUser_fkey" FOREIGN KEY ("assignedUserId", "tenantId")
          REFERENCES "User" ("id", "tenantId") ON DELETE SET NULL ("assignedUserId"),
        CONSTRAINT "Lead_status_check" CHECK ("status" IN (${sqlList(LEAD_STATUSES)})),
        CONSTRAINT "Lead_lostReason_check"
          CHECK ("lostReason" IS NULL OR "lostReason" IN (${sqlList(LEAD_LOST_REASONS)})),
        -- Perder exige motivo y el motivo solo existe en un lead perdido (L04, D6).
        CONSTRAINT "Lead_lost_reason_check" CHECK (("status" = 'lost') = ("lostReason" IS NOT NULL)),
        CONSTRAINT "Lead_source_check" CHECK ("source" IN (${sqlList(LEAD_SOURCES)})),
        CONSTRAINT "Lead_channel_check"
          CHECK ("channel" IS NULL OR "channel" IN (${sqlList(TRAFFIC_CHANNELS)})),
        CONSTRAINT "Lead_platform_check"
          CHECK ("platform" IS NULL OR "platform" IN (${sqlList(TRAFFIC_PLATFORMS)})),
        CONSTRAINT "Lead_campaign_check"
          CHECK ("campaign" IS NULL OR char_length("campaign") BETWEEN 1 AND ${String(UTM_PARAM_MAX)}),
        CONSTRAINT "Lead_landingPageType_check"
          CHECK ("landingPageType" IS NULL OR "landingPageType" IN (${sqlList(METRIC_PAGE_TYPES)})),
        CONSTRAINT "Lead_locale_check" CHECK ("locale" IS NULL OR "locale" IN (${sqlList(LISTING_LOCALES)})),
        -- Hash diario (D3): hex, nunca la IP. Largo acotado.
        CONSTRAINT "Lead_visitorDayHash_check"
          CHECK ("visitorDayHash" IS NULL OR "visitorDayHash" ~ '^[0-9a-f]{16,128}$')
      );
      -- Bandeja de P4 (modelo-datos §6) y filtros del panel.
      CREATE INDEX "Lead_tenantId_status_createdAt_idx" ON "Lead" ("tenantId", "status", "createdAt" DESC);
      CREATE INDEX "Lead_tenantId_createdAt_idx" ON "Lead" ("tenantId", "createdAt" DESC);
      CREATE INDEX "Lead_tenantId_updatedAt_idx" ON "Lead" ("tenantId", "updatedAt" DESC);
      CREATE INDEX "Lead_tenantId_contactId_idx" ON "Lead" ("tenantId", "contactId");
      CREATE INDEX "Lead_tenantId_listingId_idx" ON "Lead" ("tenantId", "listingId") WHERE "listingId" IS NOT NULL;
      CREATE INDEX "Lead_tenantId_assignedUserId_idx"
        ON "Lead" ("tenantId", "assignedUserId") WHERE "assignedUserId" IS NOT NULL;
      -- "No leidos" (columna de P4).
      CREATE INDEX "Lead_tenantId_unseen_idx" ON "Lead" ("tenantId", "createdAt" DESC) WHERE "seenAt" IS NULL;
      -- Un solo lead abierto por contacto y publicacion (la consulta general cuenta como una "publicacion").
      CREATE UNIQUE INDEX "Lead_open_contact_listing_key"
        ON "Lead" ("tenantId", "contactId", COALESCE("listingId", '${NIL_UUID}'::uuid))
        WHERE "status" IN (${sqlList(LEAD_OPEN_STATUSES)});
    `);

    // Privilegios minimos y explicitos (sin DELETE, TRUNCATE, DROP, REFERENCES ni TRIGGER); `readonly` sin acceso.
    for (const table of TENANT_TABLES) {
      await run(`GRANT ${GRANTS[table]} ON "${table}" TO app;`);
    }
    // RLS ENABLE + FORCE en la misma migracion. Sin politica de superadmin ni de system (D20, SEC-11).
    for (const table of TENANT_TABLES) {
      await run(tenantIsolationPolicy(table));
    }
  },

  async down(run) {
    for (const table of [...TENANT_TABLES].reverse()) {
      await run(`DROP TABLE IF EXISTS "${table}";`);
    }
  },
};
