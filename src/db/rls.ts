/**
 * Expresiones SQL de las politicas RLS (D18, D20). Toda migracion de una tabla de tenant nueva usa
 * `tenantIsolationPolicy()` para que la receta sea una sola.
 *
 * Los GUC (`app.*`) los fijan unicamente los helpers de `shared/tenancy` con `set_config(..., true)`:
 * - `app.tenant_id`: tenant del request o job. El superadmin NUNCA lo fija.
 * - `app.role`: '' (tenant), 'system' o 'superadmin'.
 * - `app.user_id`: usuario superadmin ya autenticado con 2FA (solo para sus propias filas).
 * - `app.audit_tenant_id`: tenant sobre el que el superadmin registra su `AuditLog` (solo INSERT).
 */
export const TENANT_EXPR = `NULLIF(current_setting('app.tenant_id', true), '')::uuid`;
export const ROLE_EXPR = `COALESCE(current_setting('app.role', true), '')`;
export const USER_EXPR = `NULLIF(current_setting('app.user_id', true), '')::uuid`;
export const AUDIT_TENANT_EXPR = `NULLIF(current_setting('app.audit_tenant_id', true), '')::uuid`;

/**
 * Condicion de aislamiento por tenant. Falla cerrada (sin `app.tenant_id` no hay filas) y solo vale para
 * el contexto de tenant plano: aunque alguien fije `app.tenant_id` junto a `app.role = 'superadmin'` o
 * 'system', esta politica no concede nada (D20, SEC-11).
 */
export function tenantIsolationCondition(column = "tenantId"): string {
  return `"${column}" = ${TENANT_EXPR} AND ${ROLE_EXPR} = ''`;
}

/** `ENABLE` + `FORCE` RLS y la politica `tenant_isolation` (USING y WITH CHECK) de una tabla con `tenantId`. */
export function tenantIsolationPolicy(table: string): string {
  return `
    ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;
    CREATE POLICY tenant_isolation ON "${table}"
      USING (${tenantIsolationCondition()})
      WITH CHECK (${tenantIsolationCondition()});
  `;
}
