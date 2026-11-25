import { type Migration } from "../sql.js";

/**
 * D45 (expand) · marca EXPLICITA de inmobiliaria bonificada. Dos columnas nulas en `Tenant`: `complimentaryReason` (3 a 200
 * caracteres) y `complimentarySince`; las dos nulas o las dos cargadas. La marca solo la pone o la quita el superadmin desde el
 * backoffice (con `AuditLog` sin el texto del motivo).
 *
 * SIN politica nueva ni funcion `SECURITY DEFINER` y SIN tocar el trigger `tenant_protect_columns` (007, 010, 042): el trigger
 * trabaja con una LISTA BLANCA de columnas editables (tenant: `legalName`, `cuit`, `brokerLicense`, `updatedAt`; `system`:
 * `status`, `statusReason`, `updatedAt`), asi que una columna nueva queda protegida por defecto: un contexto de tenant o `system`
 * que la modifique recibe `42501`; el superadmin escribe `Tenant` entera (007).
 */
export const migration: Migration = {
  name: "062-tenant-complimentary",
  async up(run) {
    await run(`
      ALTER TABLE "Tenant" ADD COLUMN "complimentaryReason" text;
      ALTER TABLE "Tenant" ADD COLUMN "complimentarySince" timestamptz;
      ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_complimentary_check"
        CHECK (
          ("complimentaryReason" IS NULL AND "complimentarySince" IS NULL)
          OR ("complimentaryReason" IS NOT NULL AND "complimentarySince" IS NOT NULL
              AND char_length("complimentaryReason") BETWEEN 3 AND 200)
        );
    `);
  },

  async down(run) {
    await run(`
      ALTER TABLE "Tenant" DROP CONSTRAINT IF EXISTS "Tenant_complimentary_check";
      ALTER TABLE "Tenant" DROP COLUMN IF EXISTS "complimentarySince";
      ALTER TABLE "Tenant" DROP COLUMN IF EXISTS "complimentaryReason";
    `);
  },
};
