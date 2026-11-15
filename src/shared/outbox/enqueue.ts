import { OutboxJobTypeSchema, type OutboxJobType } from "@smartprop/shared";
import { OutboxJobModel } from "../../db/models/outbox-job.model.js";
import { SystemClock, type Clock } from "../clock/index.js";
import { requireContext, TenancyError } from "../tenancy/index.js";
import { IdempotencyKeySchema, OutboxPayloadSchema } from "./payload.js";

export interface EnqueueInput {
  type: OutboxJobType;
  /**
   * Unica por efecto (ej. `lead:<id>:notify-tenant`). Reencolar la misma clave no hace nada. La clave
   * guardada se prefija con el tenant (o `global`), asi que un tenant no puede pisar la de otro.
   */
  idempotencyKey: string;
  /** Solo IDs y etiquetas tecnicas (ver `OutboxPayloadSchema`). */
  payload?: Record<string, unknown>;
  /** Cuando ejecutar (por defecto, ahora segun `clock`). */
  runAt?: Date;
}

export class OutboxEnqueueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboxEnqueueError";
  }
}

/**
 * Encola un efecto secundario EN LA TRANSACCION DEL CONTEXTO ACTUAL: si esa transaccion hace rollback, el
 * job no existe; si hace commit, el dato y el job quedan juntos. Falla si no hay contexto.
 *
 * - `tenantId` sale del contexto, nunca de un argumento. Con contexto `tenant` el job es de ese tenant.
 * - Con contexto `system`/`superadmin` solo se permite `admin_alert` global (`tenantId` nulo, D20):
 *   esa fila solo se puede INSERTAR (no se lee de vuelta: no usa RETURNING).
 * - Idempotente: una clave repetida se ignora (`ON CONFLICT DO NOTHING`), sin abortar la transaccion.
 */
export async function enqueue(
  input: EnqueueInput,
  clock: Clock = new SystemClock(),
): Promise<void> {
  const context = requireContext();
  const type = OutboxJobTypeSchema.parse(input.type);
  const key = IdempotencyKeySchema.safeParse(input.idempotencyKey);
  if (!key.success) throw new OutboxEnqueueError(key.error.issues[0]?.message ?? "clave invalida");
  const payload = OutboxPayloadSchema.safeParse(input.payload ?? {});
  if (!payload.success) {
    const issue = payload.error.issues[0];
    // El mensaje nombra la clave, nunca el valor.
    throw new OutboxEnqueueError(
      `payload invalido${issue?.path.length ? ` (${issue.path.join(".")})` : ""}: ${issue?.message ?? ""}`,
    );
  }

  let tenantId: string | null;
  if (context.kind === "tenant") {
    tenantId = context.tenantId;
    if (tenantId === null) throw new TenancyError("El contexto de tenant no tiene tenantId");
  } else if (context.kind === "superadmin" && type === "export") {
    // M8-04: el superadmin solicita la exportacion de UN tenant. Solo con `app.audit_tenant_id` (`withAuditTenant`); la base
    // lo exige tambien (politica de la 029). El job se ejecuta despues en el contexto de ese tenant.
    tenantId = context.auditTenantId;
    if (tenantId === null) {
      throw new OutboxEnqueueError("el job export del superadmin exige el tenant auditado");
    }
  } else if (
    context.kind === "superadmin" &&
    type === "admin_alert" &&
    context.auditTenantId !== null
  ) {
    // D25: el aviso a SmartProp de una solicitud o descarga de exportacion es un job DEL TENANT exportado (el handler lee su
    // `slug`); sin tenant auditado, un `admin_alert` del superadmin sigue siendo global (politica de la 030).
    tenantId = context.auditTenantId;
  } else {
    if (type !== "admin_alert") {
      throw new OutboxEnqueueError(
        "sin tenant solo se encola admin_alert; el resto de los jobs se encola dentro de un tenant",
      );
    }
    tenantId = null;
  }

  await OutboxJobModel.bulkCreate(
    [
      {
        tenantId,
        type,
        payload: payload.data,
        idempotencyKey: `${tenantId ?? "global"}:${key.data}`,
        status: "pending",
        attempts: 0,
        nextRunAt: input.runAt ?? clock.now(),
        lastError: null,
      },
    ],
    { ignoreDuplicates: true, returning: false, transaction: context.transaction },
  );
}
