import { USER_ROLES } from "@smartprop/shared";
import { type Migration, sqlList } from "../sql.js";

export const migration: Migration = {
  name: "002-create-user",
  async up(run) {
    await run(`
      CREATE TABLE "User" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid REFERENCES "Tenant" ("id"),
        "role" text NOT NULL,
        "email" text NOT NULL,
        "emailNorm" text NOT NULL,
        "passwordHash" text NOT NULL,
        "totpSecretEnc" text,
        "isActive" boolean NOT NULL DEFAULT true,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "User_emailNorm_key" UNIQUE ("emailNorm"),
        -- Respaldo de las claves foraneas compuestas de RefreshToken y PasswordResetToken.
        CONSTRAINT "User_id_tenantId_key" UNIQUE ("id", "tenantId"),
        CONSTRAINT "User_role_check" CHECK ("role" IN (${sqlList(USER_ROLES)})),
        CONSTRAINT "User_emailNorm_lowercase_check" CHECK ("emailNorm" = lower("emailNorm")),
        CONSTRAINT "User_role_tenant_check" CHECK (
          ("role" = 'superadmin' AND "tenantId" IS NULL)
          OR ("role" <> 'superadmin' AND "tenantId" IS NOT NULL)
        ),
        CONSTRAINT "User_superadmin_totp_check" CHECK (
          "role" <> 'superadmin' OR "totpSecretEnc" IS NOT NULL
        )
      );
      CREATE INDEX "User_tenantId_role_idx" ON "User" ("tenantId", "role");
    `);
  },
  async down(run) {
    await run(`DROP TABLE IF EXISTS "User";`);
  },
};
