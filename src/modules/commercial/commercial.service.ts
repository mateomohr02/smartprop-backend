import {
  CommercialInquiryDetailDtoSchema,
  CommercialInquiryListItemDtoSchema,
  CommercialInquiryStateSchema,
  checkCommercialInquiryAction,
  commercialInquiryAlertIdempotencyKey,
  commercialInquiryState,
  type CommercialInquiryActionName,
  type CommercialInquiryDetailDto,
  type CommercialInquiryListDto,
  type CommercialInquiryListQuery,
  type CommercialInquiryRequest,
  type CommercialInquiryState,
} from "@smartprop/shared";
import { randomUUID } from "node:crypto";
import type { Sequelize } from "sequelize";
import { z } from "zod";
import {
  INQUIRY_ACTION_AUDIT,
  type CommercialInquiryRepository,
  type InquiryRow,
} from "../../db/repositories/commercial-inquiry.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, notFound, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { enqueue } from "../../shared/outbox/index.js";
import { withSystemContext } from "../../shared/tenancy/index.js";
import { writeAudit } from "../auth/audit.js";
import { MAX_COMMERCIAL_LIST_PAGE } from "./commercial.config.js";

/** Resultado de una accion del backoffice: SOLO el estado (nunca datos personales; leerlos es `GET /:id` y queda auditado). */
export const CommercialInquiryActionResultSchema = z.object({
  id: z.uuid(),
  state: CommercialInquiryStateSchema,
  readAt: z.iso.datetime().nullable(),
  archivedAt: z.iso.datetime().nullable(),
});
export type CommercialInquiryActionResultDto = z.infer<typeof CommercialInquiryActionResultSchema>;

export interface CommercialServiceDeps {
  sequelize: Sequelize;
  repository: CommercialInquiryRepository;
  clock: Clock;
}

/** Defecto del servidor: una fila que no cumple el contrato del backoffice (500 generico, sin los datos). */
export class CommercialContractError extends Error {
  constructor(what: string) {
    super(`La consulta comercial no cumple el contrato (${what})`);
    this.name = "CommercialContractError";
  }
}

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());

function toState(row: Pick<InquiryRow, "readAt" | "archivedAt">): CommercialInquiryState {
  return commercialInquiryState(row);
}

/**
 * Consultas comerciales (M10-02, tabla global). `submit` corre en un contexto `system` PROPIO (el formulario no tiene tenant ni sesion):
 * guarda la consulta y encola el aviso en la MISMA transaccion (o ninguna de las dos). El backoffice corre en el contexto
 * `superadmin` que abre el registro. Ningun log, auditoria ni outbox lleva datos personales: solo ids.
 */
export function createCommercialService({ sequelize, repository, clock }: CommercialServiceDeps) {
  async function load(id: string, lock: boolean): Promise<InquiryRow> {
    const row = await repository.findById(id, lock);
    if (!row) throw notFound();
    return row;
  }

  async function toDetail(row: InquiryRow): Promise<CommercialInquiryDetailDto> {
    const last = await repository.lastAction(row.id);
    try {
      return CommercialInquiryDetailDtoSchema.parse({
        id: row.id,
        state: toState(row),
        createdAt: row.createdAt.toISOString(),
        readAt: iso(row.readAt),
        archivedAt: iso(row.archivedAt),
        anonymizedAt: iso(row.anonymizedAt),
        name: row.name,
        email: row.email,
        phone: row.phone,
        message: row.message,
        consentTextVersion: row.consentTextVersion,
        lastAction: last
          ? {
              action: Object.entries(INQUIRY_ACTION_AUDIT).find(
                ([, audit]) => audit === last.action,
              )?.[0],
              at: last.at.toISOString(),
              note: last.note,
            }
          : null,
      });
    } catch {
      throw new CommercialContractError("detalle");
    }
  }

  return {
    /** Guarda la consulta y encola el aviso (solo el id) en una sola transaccion `system`. */
    async submit(input: CommercialInquiryRequest): Promise<void> {
      const id = randomUUID();
      const now = clock.now();
      await withSystemContext(sequelize, async () => {
        await repository.insert(
          {
            id,
            name: input.name,
            email: input.email,
            phone: input.phone ?? null,
            message: input.message,
            consentTextVersion: input.consentTextVersion,
          },
          now,
        );
        await enqueue(
          {
            type: "admin_alert",
            idempotencyKey: commercialInquiryAlertIdempotencyKey({ inquiryId: id }),
            payload: { template: "commercial_inquiry_new", inquiryId: id },
          },
          clock,
        );
      });
    },

    /** Lista del superadmin: SIN datos personales. */
    async list(query: CommercialInquiryListQuery): Promise<CommercialInquiryListDto> {
      if (query.page > MAX_COMMERCIAL_LIST_PAGE) {
        throw validationError([
          {
            field: "page",
            message: `La página no puede superar ${String(MAX_COMMERCIAL_LIST_PAGE)}`,
          },
        ]);
      }
      const { rows, total } = await repository.list({
        state: query.state,
        from: query.from,
        to: query.to,
        order: query.order,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      try {
        return {
          items: rows.map((row) =>
            CommercialInquiryListItemDtoSchema.parse({
              id: row.id,
              state: toState(row),
              createdAt: row.createdAt.toISOString(),
              readAt: iso(row.readAt),
              archivedAt: iso(row.archivedAt),
              anonymizedAt: iso(row.anonymizedAt),
            }),
          ),
          page: query.page,
          pageSize: query.pageSize,
          total,
          totalPages: Math.ceil(total / query.pageSize),
        };
      } catch {
        throw new CommercialContractError("lista");
      }
    },

    /** Detalle CON datos personales. Leerlo queda en el `AuditLog` (solo el id: nunca los datos). */
    async detail(actor: SessionLocals, id: string): Promise<CommercialInquiryDetailDto> {
      const row = await load(id, false);
      await writeAudit({
        userId: actor.userId,
        entity: "CommercialInquiry",
        entityId: row.id,
        action: "commercial_inquiry.read",
      });
      return toDetail(row);
    },

    /** Leer, archivar o desarchivar (`checkCommercialInquiryAction`): repetir una accion es 409 `INVALID_TRANSITION`. */
    async act(
      actor: SessionLocals,
      id: string,
      action: CommercialInquiryActionName,
      note: string | undefined,
    ): Promise<CommercialInquiryActionResultDto> {
      const row = await load(id, true);
      const from = toState(row);
      const check = checkCommercialInquiryAction(from, action);
      if (!check.ok) {
        throw new CodedError(
          "La consulta no puede pasar a ese estado desde el actual",
          409,
          "INVALID_TRANSITION",
        );
      }
      const now = clock.now();
      const next =
        action === "mark_read"
          ? { readAt: now, archivedAt: null }
          : action === "archive"
            ? { readAt: row.readAt ?? now, archivedAt: now }
            : { readAt: row.readAt ?? now, archivedAt: null };
      await repository.setState(row.id, next, now);
      await writeAudit({
        userId: actor.userId,
        entity: "CommercialInquiry",
        entityId: row.id,
        action: INQUIRY_ACTION_AUDIT[action],
        before: { state: from },
        after: { state: check.next, ...(note === undefined ? {} : { note }) },
      });
      // Solo el estado: devolver el detalle entregaria datos personales sin auditar la lectura.
      return CommercialInquiryActionResultSchema.parse({
        id: row.id,
        state: check.next,
        readAt: iso(next.readAt),
        archivedAt: iso(next.archivedAt),
      });
    },
  };
}

export type CommercialService = ReturnType<typeof createCommercialService>;
