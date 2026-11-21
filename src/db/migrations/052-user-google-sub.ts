import type { Migration } from "../sql.js";

/**
 * D28 · inicio de sesion con Google. `User.googleSub` guarda el `sub` de la cuenta de Google vinculada (nada mas del
 * perfil de Google se guarda). `NULL` por defecto = sin vinculo; unico por valor (una cuenta de Google no puede
 * pertenecer a dos usuarios). Es la misma tabla `User`: RLS y `FORCE` (migracion 007) no cambian y la columna nueva no
 * abre ninguna via de acceso (el superadmin sigue sin leer `User` de un tenant, SEC-15). No hay funciones
 * `SECURITY DEFINER` nuevas: la busqueda previa al tenant usa `auth_lookup_user_by_email` (D20 ampliada).
 */
export const migration: Migration = {
  name: "052-user-google-sub",
  async up(run) {
    await run(`
      ALTER TABLE "User" ADD COLUMN "googleSub" text;
      ALTER TABLE "User" ADD CONSTRAINT "User_googleSub_length_check"
        CHECK ("googleSub" IS NULL OR char_length("googleSub") BETWEEN 1 AND 255);
      CREATE UNIQUE INDEX "User_googleSub_key" ON "User" ("googleSub") WHERE "googleSub" IS NOT NULL;
    `);
  },
  async down(run) {
    await run(`
      DROP INDEX IF EXISTS "User_googleSub_key";
      ALTER TABLE "User" DROP CONSTRAINT IF EXISTS "User_googleSub_length_check";
      ALTER TABLE "User" DROP COLUMN IF EXISTS "googleSub";
    `);
  },
};
