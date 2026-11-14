import {
  EMAIL_ADDRESS_PG_REGEX,
  EMAIL_DOMAIN_STATUSES,
} from "../../integrations/email/domain-status.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * Remitente de los emails de cada tenant (M5-03; D17 "Emails desde el dominio de la inmobiliaria", RT-09, L03).
 * Cuatro columnas en `Tenant`, SIN politica nueva ni funcion nueva:
 * - `emailFromAddress`, `emailFromName`, `emailReplyTo`: la direccion remitente, el nombre visible y la direccion de
 *   respuesta que define el cliente en el onboarding (en el dominio de la inmobiliaria).
 * - `emailDomainStatus`: `unverified` (por defecto) o `verified`. Solo `verified` habilita el envio desde el dominio
 *   del tenant; mientras tanto el worker usa el dominio de respaldo de SmartProp (L03, para no perder avisos).
 *
 * Aislamiento: son columnas de `Tenant`, que ya tiene RLS + FORCE. NO figuran en `TENANT_EDITABLE_COLUMNS` ni en
 * `SYSTEM_EDITABLE_COLUMNS` del trigger `tenant_protect_columns`: una columna nueva queda protegida por defecto, asi
 * que solo el superadmin las escribe (el onboarding / backoffice; D20). El rol del tenant las LEE (el worker arma el
 * remitente dentro de la transaccion del tenant). Son direcciones de la inmobiliaria, no datos personales de visitantes.
 *
 * Los CHECK impiden inyeccion de cabeceras: ni el nombre ni las direcciones admiten espacios en blanco de control,
 * comillas ni angulos.
 */
export const migration: Migration = {
  name: "022-tenant-email-sender",
  async up(run) {
    await run(`
      ALTER TABLE "Tenant"
        ADD COLUMN "emailFromAddress" text,
        ADD COLUMN "emailFromName" text,
        ADD COLUMN "emailReplyTo" text,
        ADD COLUMN "emailDomainStatus" text NOT NULL DEFAULT 'unverified';
      ALTER TABLE "Tenant"
        ADD CONSTRAINT "Tenant_emailFromAddress_check"
          CHECK ("emailFromAddress" IS NULL OR
                 (char_length("emailFromAddress") <= 254 AND "emailFromAddress" ~ '${EMAIL_ADDRESS_PG_REGEX}')),
        ADD CONSTRAINT "Tenant_emailReplyTo_check"
          CHECK ("emailReplyTo" IS NULL OR
                 (char_length("emailReplyTo") <= 254 AND "emailReplyTo" ~ '${EMAIL_ADDRESS_PG_REGEX}')),
        ADD CONSTRAINT "Tenant_emailFromName_check"
          CHECK ("emailFromName" IS NULL OR
                 (char_length(btrim("emailFromName")) BETWEEN 1 AND 120
                  AND "emailFromName" !~ '[[:cntrl:]<>"]')),
        ADD CONSTRAINT "Tenant_emailDomainStatus_check"
          CHECK ("emailDomainStatus" IN (${sqlList(EMAIL_DOMAIN_STATUSES)})),
        -- Un dominio verificado exige remitente.
        ADD CONSTRAINT "Tenant_emailVerified_needs_from_check"
          CHECK ("emailDomainStatus" <> 'verified' OR "emailFromAddress" IS NOT NULL);
    `);
  },

  async down(run) {
    await run(`
      ALTER TABLE "Tenant"
        DROP CONSTRAINT IF EXISTS "Tenant_emailVerified_needs_from_check",
        DROP CONSTRAINT IF EXISTS "Tenant_emailDomainStatus_check",
        DROP CONSTRAINT IF EXISTS "Tenant_emailFromName_check",
        DROP CONSTRAINT IF EXISTS "Tenant_emailReplyTo_check",
        DROP CONSTRAINT IF EXISTS "Tenant_emailFromAddress_check",
        DROP COLUMN IF EXISTS "emailDomainStatus",
        DROP COLUMN IF EXISTS "emailReplyTo",
        DROP COLUMN IF EXISTS "emailFromName",
        DROP COLUMN IF EXISTS "emailFromAddress";
    `);
  },
};
