import type { AdminAuditAction, AdminAuditEntity } from "@smartprop/shared";
import type { SessionLocals } from "../../shared/http/locals.js";
import { writeAudit } from "../auth/audit.js";

/**
 * `AuditLog` de cada accion del backoffice (M9-02; SEC-15, D20). El contexto es `superadmin`: la fila queda SIN tenant
 * (`tenantId` nulo, igual que la del catalogo) y `entityId` identifica al tenant (o a la corrida) afectado. SIN datos
 * personales: solo ids, estados, versiones y nombres de campos modificados; nunca valores de datos legales, emails,
 * direcciones ni la configuracion completa.
 */
export function auditAdmin(
  actor: SessionLocals,
  input: {
    action: AdminAuditAction;
    entity: AdminAuditEntity;
    entityId: string;
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
  },
): Promise<void> {
  return writeAudit({
    userId: actor.userId,
    entity: input.entity,
    entityId: input.entityId,
    action: input.action,
    ...(input.before ? { before: input.before } : {}),
    ...(input.after ? { after: input.after } : {}),
  });
}
