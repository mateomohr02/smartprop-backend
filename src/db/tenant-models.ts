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
 * Permisos fuera de un tenant (D20 y su ampliacion; deben coincidir con las politicas de la migracion 007):
 * - `superadminRead`: el superadmin LEE toda la tabla (politica `superadmin_read`).
 * - `nullInsert`: `system` y `superadmin` pueden INSERTAR filas con `tenantId` nulo (eventos globales).
 * - `superadminAuditInsert`: el superadmin inserta con `tenantId = app.audit_tenant_id` (solo AuditLog).
 * - `superadminSelf`: el superadmin accede solo a SUS filas sin tenant (`column` = su `app.user_id`);
 *   `create` indica si puede insertarlas (RefreshToken si; User no).
 * Ninguna tabla de datos personales (Contact, Lead, LeadActivity, Visit, Consent) lleva ninguno, nunca.
 */
export type ModelScope = "tenant-column" | "tenant-identity" | "global";

export interface ModelRegistration {
  readonly scope: ModelScope;
  readonly superadminRead?: true;
  readonly nullInsert?: true;
  readonly superadminAuditInsert?: true;
  readonly superadminSelf?: { readonly column: "id" | "userId"; readonly create: boolean };
}

export const MODEL_REGISTRY = {
  Tenant: { scope: "tenant-identity" },
  User: { scope: "tenant-column", superadminSelf: { column: "id", create: false } },
  RefreshToken: { scope: "tenant-column", superadminSelf: { column: "userId", create: true } },
  Invitation: { scope: "tenant-column" },
  PasswordResetToken: { scope: "tenant-column" },
  AuditLog: {
    scope: "tenant-column",
    superadminRead: true,
    nullInsert: true,
    superadminAuditInsert: true,
  },
  ErrorLog: { scope: "tenant-column", superadminRead: true, nullInsert: true },
  OutboxJob: { scope: "tenant-column", superadminRead: true, nullInsert: true },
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
