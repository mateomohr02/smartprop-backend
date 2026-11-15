import type { CommercialInquiryActionName } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * Acceso SQL de `CommercialInquiry` (M10-02; tabla GLOBAL, sin tenant). SQL crudo permitido solo aca y en el job de retencion. Todo
 * corre en la transaccion del contexto (`system` al guardar y anonimizar, `superadmin` en el backoffice: el trigger de la base
 * rechaza cualquier otro). Nada del usuario se interpola: los filtros viajan como parametros.
 */

export const INQUIRY_ACTION_AUDIT = {
  mark_read: "commercial_inquiry.mark_read",
  archive: "commercial_inquiry.archive",
  unarchive: "commercial_inquiry.unarchive",
} as const satisfies Record<CommercialInquiryActionName, string>;

export interface InquiryRow {
  id: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  message: string | null;
  consentTextVersion: number;
  readAt: Date | null;
  archivedAt: Date | null;
  anonymizedAt: Date | null;
  createdAt: Date;
}

export interface InquiryListFilter {
  state: "open" | "unread" | "read" | "archived" | "all";
  from?: string | undefined;
  to?: string | undefined;
  order: "asc" | "desc";
  limit: number;
  offset: number;
}

/** WHERE del listado (pura, probable sin base). `$1` y `$2` son `from` y `to` (nulos si no se piden). */
export function inquiryStateCondition(state: InquiryListFilter["state"]): string {
  switch (state) {
    case "open":
      return `"archivedAt" IS NULL`;
    case "unread":
      return `"archivedAt" IS NULL AND "readAt" IS NULL`;
    case "read":
      return `"archivedAt" IS NULL AND "readAt" IS NOT NULL`;
    case "archived":
      return `"archivedAt" IS NOT NULL`;
    case "all":
      return "true";
  }
}

export interface LastActionRow {
  action: string;
  at: Date;
  note: string | null;
}

export function createCommercialInquiryRepository(sequelize: Sequelize) {
  const query = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });
  const COLUMNS = `"id","name","email","phone","message","consentTextVersion","readAt","archivedAt","anonymizedAt","createdAt"`;

  return {
    /** Guarda una consulta nueva (sin RETURNING: el id lo genera quien llama). Solo el contexto `system` puede (trigger de la base). */
    async insert(
      values: {
        id: string;
        name: string;
        email: string;
        phone: string | null;
        message: string;
        consentTextVersion: number;
      },
      at: Date,
    ): Promise<void> {
      await sequelize.query(
        `INSERT INTO "CommercialInquiry" ("id","name","email","phone","message","consentTextVersion","createdAt","updatedAt")
         VALUES ($1::uuid,$2,$3,$4,$5,$6::integer,$7::timestamptz,$7::timestamptz)`,
        {
          bind: [
            values.id,
            values.name,
            values.email,
            values.phone,
            values.message,
            values.consentTextVersion,
            at,
          ],
          type: QueryTypes.INSERT,
          transaction: requireContext().transaction,
        },
      );
    },

    /** Lista SIN datos personales (solo estado y fechas) y el total con los mismos filtros. */
    async list(filter: InquiryListFilter): Promise<{
      rows: Array<Omit<InquiryRow, "name" | "email" | "phone" | "message" | "consentTextVersion">>;
      total: number;
    }> {
      const where = `${inquiryStateCondition(filter.state)}
        AND ($1::timestamptz IS NULL OR "createdAt" >= $1::timestamptz)
        AND ($2::timestamptz IS NULL OR "createdAt" <= $2::timestamptz)`;
      const bind = [filter.from ?? null, filter.to ?? null];
      const total = await query<{ total: string }>(
        `SELECT count(*)::text AS total FROM "CommercialInquiry" WHERE ${where}`,
        bind,
      );
      const direction = filter.order === "asc" ? "ASC" : "DESC";
      const rows = await query<
        Omit<InquiryRow, "name" | "email" | "phone" | "message" | "consentTextVersion">
      >(
        `SELECT "id","readAt","archivedAt","anonymizedAt","createdAt" FROM "CommercialInquiry"
         WHERE ${where}
         ORDER BY "createdAt" ${direction}, "id"
         LIMIT ${String(Math.trunc(filter.limit))} OFFSET ${String(Math.trunc(filter.offset))}`,
        bind,
      );
      return { rows, total: Number(total[0]?.total ?? 0) };
    },

    /** Una consulta por id (con datos personales). `lock` la bloquea para cambiar su estado (`FOR UPDATE`). */
    async findById(id: string, lock = false): Promise<InquiryRow | null> {
      const rows = await query<InquiryRow>(
        `SELECT ${COLUMNS} FROM "CommercialInquiry" WHERE "id" = $1::uuid ${lock ? "FOR UPDATE" : ""}`,
        [id],
      );
      return rows[0] ?? null;
    },

    /** Marca de lectura y archivo con la hora del reloj inyectado. */
    async setState(
      id: string,
      values: { readAt: Date | null; archivedAt: Date | null },
      at: Date,
    ): Promise<void> {
      await query(
        `UPDATE "CommercialInquiry" SET "readAt" = $2::timestamptz, "archivedAt" = $3::timestamptz, "updatedAt" = $4::timestamptz
         WHERE "id" = $1::uuid RETURNING "id"`,
        [id, values.readAt, values.archivedAt, at],
      );
    },

    /** Ultimo cambio de estado de la consulta, de su `AuditLog` (global: tenantId nulo). `note` es lo que escribio el superadmin. */
    async lastAction(id: string): Promise<LastActionRow | null> {
      const rows = await query<{ action: string; at: Date; note: string | null }>(
        `SELECT "action", "createdAt" AS "at", "after"->>'note' AS "note" FROM "AuditLog"
         WHERE "tenantId" IS NULL AND "entity" = 'CommercialInquiry' AND "entityId" = $1::uuid
           AND "action" = ANY($2::text[])
         ORDER BY "createdAt" DESC, "id" DESC LIMIT 1`,
        [id, Object.values(INQUIRY_ACTION_AUDIT)],
      );
      return rows[0] ?? null;
    },

    /**
     * Retencion (D6): anula nombre, email, telefono y mensaje de las consultas creadas en o antes de `cutoff` y no anonimizadas, y
     * fija `anonymizedAt`. Una sola sentencia (idempotente). Devuelve cuantas.
     */
    async anonymizeOlderThan(cutoff: Date, at: Date): Promise<number> {
      const rows = await query<{ id: string }>(
        `UPDATE "CommercialInquiry"
            SET "name" = NULL, "email" = NULL, "phone" = NULL, "message" = NULL,
                "anonymizedAt" = $2::timestamptz, "updatedAt" = $2::timestamptz
          WHERE "anonymizedAt" IS NULL AND "createdAt" <= $1::timestamptz
          RETURNING "id"`,
        [cutoff, at],
      );
      return rows.length;
    },
  };
}

export type CommercialInquiryRepository = ReturnType<typeof createCommercialInquiryRepository>;
