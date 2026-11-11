import { ASSIGNABLE_ROLES } from "@smartprop/shared";
import { type Migration, sqlList } from "../sql.js";

export const migration: Migration = {
  name: "003-create-auth-tokens",
  async up(run) {
    await run(`
      CREATE TABLE "RefreshToken" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "userId" uuid NOT NULL REFERENCES "User" ("id") ON DELETE CASCADE,
        "tenantId" uuid REFERENCES "Tenant" ("id"),
        "tokenHash" text NOT NULL,
        "familyId" uuid NOT NULL,
        "replacedBy" uuid REFERENCES "RefreshToken" ("id") ON DELETE SET NULL,
        "expiresAt" timestamptz NOT NULL,
        "revokedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "RefreshToken_tokenHash_key" UNIQUE ("tokenHash"),
        -- El tenant del token coincide con el del usuario (no se evalua si es nulo: superadmin).
        CONSTRAINT "RefreshToken_user_tenant_fkey" FOREIGN KEY ("userId", "tenantId")
          REFERENCES "User" ("id", "tenantId") ON DELETE CASCADE
      );
      CREATE INDEX "RefreshToken_tenantId_userId_idx" ON "RefreshToken" ("tenantId", "userId");
      CREATE INDEX "RefreshToken_userId_idx" ON "RefreshToken" ("userId");
      CREATE INDEX "RefreshToken_familyId_idx" ON "RefreshToken" ("familyId");
      CREATE INDEX "RefreshToken_expiresAt_idx" ON "RefreshToken" ("expiresAt");

      CREATE TABLE "Invitation" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "emailNorm" text NOT NULL,
        "role" text NOT NULL,
        "tokenHash" text NOT NULL,
        "expiresAt" timestamptz NOT NULL,
        "acceptedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Invitation_tokenHash_key" UNIQUE ("tokenHash"),
        CONSTRAINT "Invitation_role_check" CHECK ("role" IN (${sqlList(ASSIGNABLE_ROLES)})),
        CONSTRAINT "Invitation_emailNorm_lowercase_check" CHECK ("emailNorm" = lower("emailNorm"))
      );
      CREATE INDEX "Invitation_tenantId_emailNorm_idx" ON "Invitation" ("tenantId", "emailNorm");
      CREATE INDEX "Invitation_tenantId_expiresAt_idx" ON "Invitation" ("tenantId", "expiresAt");

      CREATE TABLE "PasswordResetToken" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "userId" uuid NOT NULL REFERENCES "User" ("id") ON DELETE CASCADE,
        "tokenHash" text NOT NULL,
        "expiresAt" timestamptz NOT NULL,
        "usedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PasswordResetToken_tokenHash_key" UNIQUE ("tokenHash"),
        CONSTRAINT "PasswordResetToken_user_tenant_fkey" FOREIGN KEY ("userId", "tenantId")
          REFERENCES "User" ("id", "tenantId") ON DELETE CASCADE
      );
      CREATE INDEX "PasswordResetToken_tenantId_userId_idx" ON "PasswordResetToken" ("tenantId", "userId");
    `);
  },
  async down(run) {
    await run(`
      DROP TABLE IF EXISTS "PasswordResetToken";
      DROP TABLE IF EXISTS "Invitation";
      DROP TABLE IF EXISTS "RefreshToken";
    `);
  },
};
