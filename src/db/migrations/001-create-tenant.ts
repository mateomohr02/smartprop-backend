import { TENANT_SLUG_REGEX, TENANT_STATUSES } from "@smartprop/shared";
import { type Migration, sqlList } from "../sql.js";

/** Forma `Area/Ciudad` de una zona IANA (la validacion completa la hace `TenantTimezoneSchema`). */
const TIMEZONE_SHAPE = "^[A-Z][A-Za-z_]*(/[A-Za-z0-9_+-]+)+$";

export const migration: Migration = {
  name: "001-create-tenant",
  async up(run) {
    await run(`
      CREATE TABLE "Tenant" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "slug" text NOT NULL,
        "timezone" text NOT NULL,
        "status" text NOT NULL DEFAULT 'provisioning',
        "domain" text,
        "siteUrl" text,
        "legalName" text,
        "cuit" text,
        "brokerLicense" text,
        "revalidateSecretEnc" text,
        "siteApiKeyEnc" text,
        "vercelProjectId" text,
        "wave" text,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Tenant_slug_key" UNIQUE ("slug"),
        CONSTRAINT "Tenant_slug_format_check" CHECK ("slug" ~ '${TENANT_SLUG_REGEX.source}'),
        CONSTRAINT "Tenant_timezone_format_check" CHECK ("timezone" ~ '${TIMEZONE_SHAPE}'),
        CONSTRAINT "Tenant_status_check" CHECK ("status" IN (${sqlList(TENANT_STATUSES)}))
      );
      CREATE INDEX "Tenant_status_idx" ON "Tenant" ("status");
    `);
  },
  async down(run) {
    await run(`DROP TABLE IF EXISTS "Tenant";`);
  },
};
