import { AsyncLocalStorage } from "node:async_hooks";
import type { Transaction } from "sequelize";

/**
 * Quien opera dentro de la transaccion (D20):
 * - `tenant`: un request autenticado/firmado o un job trabajando sobre UN tenant (`app.tenant_id`).
 * - `superadmin`: backoffice; `app.role = 'superadmin'` (tras validar el 2FA). Nunca lleva `tenantId`.
 *   `userId` habilita sus propias filas sin tenant; `auditTenantId`, el INSERT de su `AuditLog`.
 * - `system`: proceso del worker que solo lista `Tenant`/`Subscription`; `app.role = 'system'`.
 */
export type ContextKind = "tenant" | "system" | "superadmin";

export interface TenancyContext {
  readonly kind: ContextKind;
  /** Solo en el contexto `tenant`; nulo en `system` y `superadmin`. */
  readonly tenantId: string | null;
  /** Solo `superadmin`: su usuario (app.user_id). */
  readonly userId: string | null;
  /** Solo `superadmin`: tenant de su `AuditLog` (app.audit_tenant_id). */
  readonly auditTenantId: string | null;
  /** Transaccion abierta con `app.tenant_id` / `app.role` ya fijados (SET LOCAL). */
  readonly transaction: Transaction;
}

/** El contexto viaja con AsyncLocalStorage: lo ven todas las consultas de la misma cadena asincrona. */
const storage = new AsyncLocalStorage<TenancyContext>();

export function runWithContext<T>(context: TenancyContext, fn: () => T): T {
  return storage.run(context, fn);
}

/**
 * Ejecuta `fn` FUERA del contexto actual (otra cadena asincrona sin contexto), para abrir una transaccion INDEPENDIENTE
 * (otra conexion) que se confirme aunque la del request haga rollback: p. ej. dejar la auditoria de un rechazo de 2FA en el
 * backoffice, donde un 4xx revierte la transaccion del request. Solo para eso: los contextos siguen sin anidarse.
 */
export function runOutsideContext<T>(fn: () => T): T {
  return storage.exit(fn);
}

/** Contexto actual o `undefined` si el codigo corre fuera de una transaccion de tenant/sistema. */
export function getContext(): TenancyContext | undefined {
  return storage.getStore();
}

export class TenancyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenancyError";
  }
}

export function requireContext(): TenancyContext {
  const context = storage.getStore();
  if (!context) {
    throw new TenancyError(
      "Consulta fuera de un contexto de tenant: use withTenantContext/withSystemContext/withSuperadminContext",
    );
  }
  return context;
}

/** `tenantId` del contexto actual. Lanza si no hay contexto o si es `system`/`superadmin` sin tenant. */
export function requireTenantId(): string {
  const { tenantId } = requireContext();
  if (!tenantId) throw new TenancyError("El contexto actual no tiene tenant");
  return tenantId;
}
