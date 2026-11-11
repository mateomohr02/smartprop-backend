import { AuditLogModel } from "../../db/models/audit-log.model.js";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * Registro de auditoria de acciones sensibles. SIN datos personales: solo ids, la accion y, si hace
 * falta, valores tecnicos (el rol). El `tenantId` sale del contexto (nulo en el del superadmin, que la
 * politica `null_insert` permite insertar).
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
    { transaction: context.transaction },
  );
}
