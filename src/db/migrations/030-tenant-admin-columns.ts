import { BLOCK_REASONS } from "@smartprop/shared";
import { type Migration, sqlList } from "../sql.js";

/** Columnas de `Tenant` que puede editar un contexto de tenant (igual que en la 007 y la 010). */
const TENANT_EDITABLE_COLUMNS = ["legalName", "cuit", "brokerLicense", "updatedAt"] as const;
/** Columnas de `Tenant` que `system` puede editar: la 010 las limitaba a `status`; M9 suma el motivo. */
const SYSTEM_EDITABLE_COLUMNS = ["status", "statusReason", "updatedAt"] as const;
const LEGACY_SYSTEM_EDITABLE_COLUMNS = ["status", "updatedAt"] as const;

const sqlArray = (columns: readonly string[]): string =>
  `ARRAY[${columns.map((c) => `'${c}'`).join(", ")}]`;

function protectColumnsFunction(systemColumns: readonly string[]): string {
  return `
    CREATE OR REPLACE FUNCTION tenant_protect_columns() RETURNS trigger
      LANGUAGE plpgsql
      SET search_path = pg_catalog, pg_temp
      AS $fn$
      DECLARE
        ctx_role text := COALESCE(current_setting('app.role', true), '');
        allowed text[];
      BEGIN
        IF ctx_role = 'superadmin' THEN
          RETURN NEW;
        ELSIF ctx_role = 'system' THEN
          allowed := ${sqlArray(systemColumns)};
        ELSE
          allowed := ${sqlArray(TENANT_EDITABLE_COLUMNS)};
        END IF;
        IF (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed) THEN
          RAISE EXCEPTION 'este contexto no puede modificar estas columnas de Tenant'
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN NEW;
      END
      $fn$;
  `;
}

/**
 * Backoffice (M9-02; D1, D15, D20): columnas de `Tenant` que necesita el alta y el cambio de estado manual.
 * SIN politica nueva ni funcion `SECURITY DEFINER`: `Tenant` ya tiene RLS + FORCE y el superadmin ya la escribe
 * entera (007).
 *
 * - `statusReason`: por que el panel esta bloqueado (`payment_overdue`, `subscription_canceled`, `admin_action`).
 *   Un cambio manual del superadmin deja `admin_action`; el job de suscripciones (`system`, L11) la escribe junto
 *   con `status` (por eso se suma a las columnas editables de `system` en el trigger). Un pago registrado NO
 *   desbloquea un tenant bloqueado por `admin_action`: lo decide la logica del job leyendo esta columna.
 * - `wave` sigue siendo texto: el contrato (`WaveSchema`) admite solo las tandas del MVP-A (0 piloto, 1 resto) y la API
 *   interpreta cualquier otro valor o el nulo como la tanda 1. Sin CHECK a proposito (expand/contract, D4).
 * - Unicidad del dominio propio (D1.5): un solo tenant por dominio, sin distinguir mayusculas ni el `www.` inicial
 *   (misma clave que `domainUniquenessKey` de `@smartprop/shared`).
 */
export const migration: Migration = {
  name: "030-tenant-admin-columns",
  async up(run) {
    await run(`
      ALTER TABLE "Tenant" ADD COLUMN "statusReason" text;
      ALTER TABLE "Tenant"
        ADD CONSTRAINT "Tenant_statusReason_check"
          CHECK ("statusReason" IS NULL OR "statusReason" IN (${sqlList(BLOCK_REASONS)}));
      CREATE UNIQUE INDEX "Tenant_domain_key" ON "Tenant" ((regexp_replace(lower("domain"), '^www\\.', '')))
        WHERE "domain" IS NOT NULL;
    `);
    await run(protectColumnsFunction(SYSTEM_EDITABLE_COLUMNS));
  },

  async down(run) {
    await run(protectColumnsFunction(LEGACY_SYSTEM_EDITABLE_COLUMNS));
    await run(`
      DROP INDEX IF EXISTS "Tenant_domain_key";
      ALTER TABLE "Tenant"
        DROP CONSTRAINT IF EXISTS "Tenant_statusReason_check";
      ALTER TABLE "Tenant" DROP COLUMN IF EXISTS "statusReason";
    `);
  },
};
