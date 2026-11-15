import {
  ADMIN_AUDIT_ACTIONS,
  ERROR_MESSAGE_DTO_MAX,
  ERROR_STACK_DTO_MAX,
  OUTBOX_LAST_ERROR_DTO_MAX,
  checkErrorLogAction,
  checkOutboxRetry,
  redactErrorText,
  type ErrorLogAction,
  type ErrorLogActionName,
  type ErrorLogDetailDto,
  type ErrorLogListDto,
  type ErrorLogListItemDto,
  type ErrorLogListQuery,
  type OutboxFailedListDto,
  type OutboxFailedListQuery,
  type OutboxRetryResultDto,
  type RetryOutboxJob,
} from "@smartprop/shared";
import { ErrorLogModel } from "../../db/models/error-log.model.js";
import { OutboxJobModel } from "../../db/models/outbox-job.model.js";
import type {
  AdminOpsRepository,
  ErrorDetailRow,
  ErrorRow,
} from "../../db/repositories/admin-ops.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { scrubStack, scrubText } from "../../shared/errorlog/index.js";
import { CodedError, notFound } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { requireContext } from "../../shared/tenancy/index.js";
import { auditAdmin } from "./admin.audit.js";

export interface AdminOpsServiceDeps {
  repository: AdminOpsRepository;
  clock: Clock;
}

function toListItem(row: ErrorRow): ErrorLogListItemDto {
  const tenant =
    row.tenantId !== null && row.tenantSlug !== null
      ? { id: row.tenantId, slug: row.tenantSlug }
      : null;
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    source: row.source,
    // Segunda barrera: el registro ya filtra al guardar; aca se vuelve a tachar antes de salir al backoffice.
    errorType: redactErrorText(row.errorType, 200),
    message: redactErrorText(row.message, ERROR_MESSAGE_DTO_MAX),
    route: row.route === null ? null : redactErrorText(row.route, 300),
    method: row.method === null ? null : row.method.slice(0, 10),
    release: row.release === null ? null : row.release.slice(0, 80),
    tenant,
    count: row.count,
    // Los errores sin tenant no cuentan repeticiones (tercera ampliacion de D20).
    countKnown: tenant !== null,
    firstSeenAt: new Date(row.firstSeenAt).toISOString(),
    lastSeenAt: new Date(row.lastSeenAt).toISOString(),
    status: row.status,
  };
}

/** El stack ya viene filtrado del registro; se vuelve a pasar por el limpiador linea por linea (conserva los saltos). */
function redactStack(stack: string): string {
  const lines = scrubStack(stack)
    .split("\n")
    .map((line) => redactErrorText(line, 300));
  const joined = lines.join("\n");
  return joined.length > ERROR_STACK_DTO_MAX
    ? joined.slice(0, ERROR_STACK_DTO_MAX - 1) + "…"
    : joined;
}

/**
 * Operacion del backoffice (B3; M9-02, D17, D15, L08): errores agrupados (lista, detalle, resolver, reabrir) y envios
 * fallidos del outbox (lista y reintento). Contexto `superadmin`. SIN datos personales: ni `userId` del error, ni `payload`
 * ni destinatarios del job; los textos pasan por `redactErrorText`. Resolver o reintentar exige una nota, que queda en el
 * `AuditLog` (limpiada de emails y telefonos); el recurso inexistente responde 404.
 */
export function createAdminOpsService({ repository, clock }: AdminOpsServiceDeps) {
  async function detailOf(id: string): Promise<ErrorLogDetailDto> {
    const row: ErrorDetailRow | null = await repository.findError(id);
    if (!row) throw notFound();
    const last = await repository.lastStatusChange(id);
    return {
      ...toListItem(row),
      stack: row.stack === null ? null : redactStack(row.stack),
      browser: row.browser === null ? null : redactErrorText(row.browser, 200),
      lastStatusChange: last
        ? {
            to: last.to,
            at: new Date(last.at).toISOString(),
            note: last.note === null ? null : last.note.slice(0, 500),
          }
        : null,
    };
  }

  async function changeStatus(
    actor: SessionLocals,
    id: string,
    action: ErrorLogActionName,
    input: ErrorLogAction,
  ): Promise<ErrorLogDetailDto> {
    const { transaction } = requireContext();
    const current = await ErrorLogModel.findOne({
      where: { id },
      attributes: ["id", "status"],
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!current) throw notFound();
    const check = checkErrorLogAction(current.status, action);
    if (!check.ok) throw new CodedError("El estado del error ya cambio", 409, check.code);
    await ErrorLogModel.update({ status: check.next }, { where: { id } });
    await auditAdmin(actor, {
      action:
        action === "resolve" ? ADMIN_AUDIT_ACTIONS.errorResolve : ADMIN_AUDIT_ACTIONS.errorReopen,
      entity: "ErrorLog",
      entityId: id,
      before: { status: current.status },
      // La nota es texto libre del superadmin: pasa por el limpiador de datos personales.
      after: { to: check.next, note: scrubText(input.note, 500) },
    });
    return detailOf(id);
  }

  return {
    async listErrors(query: ErrorLogListQuery): Promise<ErrorLogListDto> {
      const { rows, total } = await repository.listErrors(query);
      return {
        items: rows.map(toListItem),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      };
    },

    getError: detailOf,

    resolveError: (actor: SessionLocals, id: string, input: ErrorLogAction) =>
      changeStatus(actor, id, "resolve", input),

    reopenError: (actor: SessionLocals, id: string, input: ErrorLogAction) =>
      changeStatus(actor, id, "reopen", input),

    async listFailedJobs(query: OutboxFailedListQuery): Promise<OutboxFailedListDto> {
      const { rows, total } = await repository.listFailedJobs(query);
      return {
        items: rows.map((row) => ({
          id: row.id,
          type: row.type,
          tenant:
            row.tenantId !== null && row.tenantSlug !== null
              ? { id: row.tenantId, slug: row.tenantSlug }
              : null,
          idempotencyKey: row.idempotencyKey,
          attempts: Math.max(1, row.attempts),
          lastError:
            row.lastError === null
              ? null
              : redactErrorText(row.lastError, OUTBOX_LAST_ERROR_DTO_MAX),
          createdAt: new Date(row.createdAt).toISOString(),
          failedAt: new Date(row.updatedAt).toISOString(),
        })),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      };
    },

    /**
     * L08 · reintenta un envio fallido: `failed` -> `pending` con `nextRunAt` ahora y los intentos en cero. No toca el
     * payload ni la clave de idempotencia (los handlers son idempotentes). Cualquier otro estado: 409.
     */
    async retryJob(
      actor: SessionLocals,
      id: string,
      input: RetryOutboxJob,
    ): Promise<OutboxRetryResultDto> {
      // Sin `payload` en la consulta: el superadmin no lee los datos del envio. Sin `FOR UPDATE`: la politica de UPDATE
      // solo alcanza los `failed` (bloquear un pending o done no daria la fila); la guarda es el UPDATE condicional.
      const job = await OutboxJobModel.findOne({
        where: { id },
        attributes: ["id", "status", "attempts", "type"],
      });
      if (!job) throw notFound();
      const check = checkOutboxRetry(job.status);
      if (!check.ok) throw new CodedError("Solo se reintenta un envio fallido", 409, check.code);
      const now = clock.now();
      const [changed] = await OutboxJobModel.update(
        { status: check.next, attempts: 0, nextRunAt: now },
        { where: { id, status: "failed" } },
      );
      // Otro reintento (o el worker) lo movio entre la lectura y el UPDATE.
      if (changed === 0) {
        throw new CodedError("Solo se reintenta un envio fallido", 409, "INVALID_TRANSITION");
      }
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.outboxRetry,
        entity: "OutboxJob",
        entityId: id,
        before: { status: job.status, attempts: job.attempts, type: job.type },
        after: { status: "pending", note: scrubText(input.note, 500) },
      });
      return { id, status: "pending", attempts: 0, retriedAt: now.toISOString() };
    },
  };
}

export type AdminOpsService = ReturnType<typeof createAdminOpsService>;
