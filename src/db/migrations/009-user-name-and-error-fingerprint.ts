import type { Migration } from "../sql.js";

/** Largo maximo del nombre de una persona (CHECK de 1 a 120). */
export const PERSON_NAME_MAX_LENGTH = 120;

/**
 * Ampliaciones confirmadas tras la revision de seguridad de M1-03 (se registran como ampliacion de D20):
 * 1. `ErrorLog.fingerprint` deja de ser unico global (con RLS por tenant, un conflicto contra el error de
 *    otro tenant daba violacion de unicidad en lugar de actualizar): unico por `(tenantId, fingerprint)`,
 *    con NULLS NOT DISTINCT para que los errores sin tenant tambien deduplicen (Postgres 15+).
 * 2. `User.name` e `Invitation.name`: obligatorios, 1 a 120 caracteres.
 */
export const migration: Migration = {
  name: "009-user-name-and-error-fingerprint",
  async up(run) {
    await run(`
      ALTER TABLE "ErrorLog" DROP CONSTRAINT "ErrorLog_fingerprint_key";
      ALTER TABLE "ErrorLog" ADD CONSTRAINT "ErrorLog_tenantId_fingerprint_key"
        UNIQUE NULLS NOT DISTINCT ("tenantId", "fingerprint");

      -- Las filas existentes reciben un nombre derivado del email; la columna queda sin default.
      ALTER TABLE "User" ADD COLUMN "name" text;
      UPDATE "User" SET "name" = left(COALESCE(NULLIF(split_part("email", '@', 1), ''), 'Usuario'), ${PERSON_NAME_MAX_LENGTH});
      ALTER TABLE "User" ALTER COLUMN "name" SET NOT NULL;
      ALTER TABLE "User" ADD CONSTRAINT "User_name_length_check"
        CHECK (char_length("name") BETWEEN 1 AND ${PERSON_NAME_MAX_LENGTH});

      ALTER TABLE "Invitation" ADD COLUMN "name" text;
      UPDATE "Invitation" SET "name" = left(COALESCE(NULLIF(split_part("emailNorm", '@', 1), ''), 'Usuario'), ${PERSON_NAME_MAX_LENGTH});
      ALTER TABLE "Invitation" ALTER COLUMN "name" SET NOT NULL;
      ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_name_length_check"
        CHECK (char_length("name") BETWEEN 1 AND ${PERSON_NAME_MAX_LENGTH});
    `);
  },
  async down(run) {
    await run(`
      ALTER TABLE "Invitation" DROP CONSTRAINT "Invitation_name_length_check";
      ALTER TABLE "Invitation" DROP COLUMN "name";
      ALTER TABLE "User" DROP CONSTRAINT "User_name_length_check";
      ALTER TABLE "User" DROP COLUMN "name";
      ALTER TABLE "ErrorLog" DROP CONSTRAINT "ErrorLog_tenantId_fingerprint_key";
      ALTER TABLE "ErrorLog" ADD CONSTRAINT "ErrorLog_fingerprint_key" UNIQUE ("fingerprint");
    `);
  },
};
