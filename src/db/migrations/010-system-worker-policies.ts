import { ROLE_EXPR } from "../rls.js";
import type { Migration } from "../sql.js";

/** Columnas de `Tenant` que puede editar un contexto de tenant (igual que en la 007). */
const TENANT_EDITABLE_COLUMNS = ["legalName", "cuit", "brokerLicense", "updatedAt"] as const;
/** Columnas de `Tenant` que puede editar `system` (job de suscripciones, L11): solo el estado. */
const SYSTEM_EDITABLE_COLUMNS = ["status", "updatedAt"] as const;

const sqlArray = (columns: readonly string[]): string =>
  `ARRAY[${columns.map((c) => `'${c}'`).join(", ")}]`;

/**
 * Funcion del trigger `tenant_protect_columns`. Comun (no SECURITY DEFINER): corre con los permisos de
 * quien actualiza. `superadmin` conserva todo; `system` solo `status` y `updatedAt`; el contexto de tenant
 * plano solo sus datos fiscales. Una columna nueva de `Tenant` queda protegida por defecto.
 */
function protectColumnsFunction(): string {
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
          allowed := ${sqlArray(SYSTEM_EDITABLE_COLUMNS)};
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

/** Version de la migracion 007 (solo superadmin vs resto), para el `down`. */
function legacyProtectColumnsFunction(): string {
  return `
    CREATE OR REPLACE FUNCTION tenant_protect_columns() RETURNS trigger
      LANGUAGE plpgsql
      SET search_path = pg_catalog, pg_temp
      AS $fn$
      BEGIN
        IF COALESCE(current_setting('app.role', true), '') <> 'superadmin'
           AND (to_jsonb(NEW) - ${sqlArray(TENANT_EDITABLE_COLUMNS)})
               IS DISTINCT FROM
               (to_jsonb(OLD) - ${sqlArray(TENANT_EDITABLE_COLUMNS)})
        THEN
          RAISE EXCEPTION 'solo el superadmin puede modificar estas columnas de Tenant'
            USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN NEW;
      END
      $fn$;
  `;
}

/**
 * Segunda ampliacion de D20 para el worker (decisiones confirmadas):
 * 1. `system` lee y actualiza `OutboxJob` SOLO con `tenantId` nulo (alertas globales `admin_alert`), con
 *    `FOR UPDATE SKIP LOCKED`. Sin DELETE; ninguna fila de tenant es visible para `system`.
 * 2. `system` actualiza `Tenant` SOLO en `status` y `updatedAt` (job de suscripciones). El limite de columnas
 *    lo impone el trigger `tenant_protect_columns`; sin INSERT ni DELETE. Las transiciones validas de `status`
 *    son logica de L11 (hito posterior).
 * El privilegio UPDATE de `app` sobre `Tenant` y `OutboxJob` ya existe a nivel de tabla (007): el rol `app`
 * es unico para los tres contextos, asi que lo que distingue a cada uno son las politicas y el trigger.
 */
export const migration: Migration = {
  name: "010-system-worker-policies",
  async up(run) {
    await run(`
      CREATE POLICY system_null_select ON "OutboxJob" FOR SELECT
        USING ("tenantId" IS NULL AND ${ROLE_EXPR} = 'system');
      CREATE POLICY system_null_update ON "OutboxJob" FOR UPDATE
        USING ("tenantId" IS NULL AND ${ROLE_EXPR} = 'system')
        WITH CHECK ("tenantId" IS NULL AND ${ROLE_EXPR} = 'system');

      CREATE POLICY system_update ON "Tenant" FOR UPDATE
        USING (${ROLE_EXPR} = 'system')
        WITH CHECK (${ROLE_EXPR} = 'system');
    `);
    await run(protectColumnsFunction());
  },
  async down(run) {
    await run(legacyProtectColumnsFunction());
    await run(`
      DROP POLICY IF EXISTS system_update ON "Tenant";
      DROP POLICY IF EXISTS system_null_update ON "OutboxJob";
      DROP POLICY IF EXISTS system_null_select ON "OutboxJob";
    `);
  },
};
