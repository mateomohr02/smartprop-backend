/**
 * Registro explicito de modelos segun su relacion con el tenant. Un modelo nuevo DEBE agregarse aca
 * (`installTenantGuard` falla si encuentra uno sin registrar). Se indexa por nombre de tabla, igual que
 * el catalogo de Postgres, para que la suite de aislamiento (M1-09) pueda enumerarlos.
 *
 * - `tenant-column`: tabla con columna `tenantId`. El guard exige `tenantId` en el `where` y que
 *   coincida con el del contexto. Lleva RLS con politica `tenant_isolation`.
 * - `tenant-identity`: `Tenant` (sin `tenantId`; su identidad es `id`). Politica por `id = app.tenant_id`.
 * - `global`: infraestructura sin datos de tenant ni RLS (`LoginRateLimit`, solo hashes).
 *
 * `superadminRead`: D20 permite al superadmin LEER esa tabla sin tenant (politica `superadmin_read`).
 * Ninguna tabla de datos personales (Contact, Lead, LeadActivity, Visit, Consent) lo lleva, nunca.
 */
export type ModelScope = "tenant-column" | "tenant-identity" | "global";

export interface ModelRegistration {
  readonly scope: ModelScope;
  readonly superadminRead?: true;
}

export const MODEL_REGISTRY = {
  Tenant: { scope: "tenant-identity" },
  User: { scope: "tenant-column" },
  RefreshToken: { scope: "tenant-column" },
  Invitation: { scope: "tenant-column" },
  PasswordResetToken: { scope: "tenant-column" },
  AuditLog: { scope: "tenant-column", superadminRead: true },
  ErrorLog: { scope: "tenant-column", superadminRead: true },
  OutboxJob: { scope: "tenant-column", superadminRead: true },
  LoginRateLimit: { scope: "global" },
} as const satisfies Record<string, ModelRegistration>;

export function getModelRegistration(tableName: string): ModelRegistration | undefined {
  return (MODEL_REGISTRY as Record<string, ModelRegistration>)[tableName];
}

/** Tablas con columna `tenantId` (las que enumera M1-09 para generar la suite). */
export function tenantColumnTables(): string[] {
  return Object.entries(MODEL_REGISTRY as Record<string, ModelRegistration>)
    .filter(([, entry]) => entry.scope === "tenant-column")
    .map(([table]) => table)
    .sort();
}
