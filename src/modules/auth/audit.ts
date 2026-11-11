import { AuditLogModel } from "../../db/models/audit-log.model.js";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * Registro de auditoria de acciones sensibles. SIN datos personales: solo ids, la accion y, si hace
 * falta, valores tecnicos (el rol, el resultado). Nunca un codigo TOTP, una contrasena ni un token. El
 * `tenantId` sale del contexto (nulo en el del superadmin y en el de `system`, que la politica
 * `null_insert` permite insertar).
 */
export async function writeAudit(input: {
  userId: string | null;
  entity: string;
  entityId: string;
  action: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}): Promise<void> {
  const context = requireContext();
  await AuditLogModel.create(
    {
      tenantId: context.tenantId,
      userId: input.userId,
      entity: input.entity,
      entityId: input.entityId,
      action: input.action,
      before: input.before ?? null,
      after: input.after ?? null,
    },
    // Sin RETURNING: el contexto `system` (auditoria previa al 2FA) puede insertar filas sin tenant pero no leerlas.
    { transaction: context.transaction, returning: false },
  );
}
