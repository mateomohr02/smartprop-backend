import type { Migration } from "../sql.js";

/**
 * M1-04b · endurecimiento de auth.
 *
 * - `User.totpLastStep`: ultimo paso TOTP aceptado del superadmin. El siguiente codigo debe ser de un paso
 *   MAYOR (un codigo ya usado, o uno anterior al ultimo usado, no sirve ni dentro de su ventana de validez).
 * - `RefreshToken.mfaVerifiedAt`: instante en que la sesion paso el 2FA. Solo lo escribe `login/2fa` y lo
 *   hereda cada rotacion; `refresh` y `authenticate` exigen que el superadmin lo tenga (la marca `mfa` ya no
 *   depende solo de "el superadmin tiene un refresh").
 * - Indice unico parcial: un tenant tiene a lo sumo UN titular (`owner`). La transferencia degrada primero
 *   al actual y despues promueve al destino, asi que el indice nunca se viola dentro de una transaccion.
 *
 * Las tablas ya tienen RLS + FORCE y sus privilegios (007): agregar columnas no cambia politicas ni grants.
 */
export const migration: Migration = {
  name: "011-auth-hardening",
  async up(run) {
    await run(`
      ALTER TABLE "User" ADD COLUMN "totpLastStep" bigint;
      ALTER TABLE "RefreshToken" ADD COLUMN "mfaVerifiedAt" timestamptz;
      -- Las sesiones de superadmin que ya existen nacieron todas de login/2fa: se marcan al crearse.
      UPDATE "RefreshToken" SET "mfaVerifiedAt" = "createdAt" WHERE "tenantId" IS NULL;
      CREATE UNIQUE INDEX "User_tenantId_owner_key" ON "User" ("tenantId") WHERE "role" = 'owner';
    `);
  },
  async down(run) {
    await run(`
      DROP INDEX IF EXISTS "User_tenantId_owner_key";
      ALTER TABLE "RefreshToken" DROP COLUMN IF EXISTS "mfaVerifiedAt";
      ALTER TABLE "User" DROP COLUMN IF EXISTS "totpLastStep";
    `);
  },
};
