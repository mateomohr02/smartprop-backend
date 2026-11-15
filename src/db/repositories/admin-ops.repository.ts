import type {
  ErrorLogListQuery,
  ErrorLogStatus,
  ErrorSource,
  OutboxFailedListQuery,
  OutboxJobType,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * Consultas de la operacion del backoffice (B3, M9-02; D17, D15, D20): errores agrupados y envios fallidos. SQL crudo
 * permitido solo aca, en la transaccion del contexto `superadmin` (politicas `superadmin_read` de `ErrorLog`, `OutboxJob`,
 * `Tenant` y `AuditLog`). NUNCA se selecciona `ErrorLog.userId` (es un usuario: SEC-15) ni `OutboxJob.payload` (D20: el
 * superadmin no lee los datos de un envio); del tenant solo `id` y `slug`. Todo viaja como parametro `$n`.
 */

export interface ErrorRow {
  id: string;
  fingerprint: string;
  source: ErrorSource;
  errorType: string;
  message: string;
  route: string | null;
  method: string | null;
  release: string | null;
  tenantId: string | null;
  tenantSlug: string | null;
  count: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  status: ErrorLogStatus;
}

export interface ErrorDetailRow extends ErrorRow {
  stack: string | null;
  browser: string | null;
}

export interface LastStatusChangeRow {
  to: ErrorLogStatus;
  note: string | null;
  at: Date;
}

export interface OutboxFailedRow {
  id: string;
  type: OutboxJobType;
  tenantId: string | null;
  tenantSlug: string | null;
  idempotencyKey: string;
  attempts: number;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const ERROR_SORT: Record<ErrorLogListQuery["sort"], string> = {
  lastSeenAt: `e."lastSeenAt"`,
  firstSeenAt: `e."firstSeenAt"`,
  count: `e."count"`,
};

const OUTBOX_SORT: Record<OutboxFailedListQuery["sort"], string> = {
  updatedAt: `j."updatedAt"`,
  createdAt: `j."createdAt"`,
  attempts: `j."attempts"`,
};

const ERROR_COLUMNS = `e."id", e."fingerprint", e."source", e."errorType", e."message", e."route", e."method", e."release",
  e."tenantId", t."slug" AS "tenantSlug", e."count", e."firstSeenAt", e."lastSeenAt", e."status"`;

export function createAdminOpsRepository(sequelize: Sequelize) {
  function query<T extends object>(sql: string, bind: unknown[]): Promise<T[]> {
    const { transaction } = requireContext();
    return sequelize.query<T>(sql, { bind, type: QueryTypes.SELECT, transaction });
  }

  return {
    async listErrors(q: ErrorLogListQuery): Promise<{ rows: ErrorRow[]; total: number }> {
      const bind: unknown[] = [];
      const where: string[] = [];
      const param = (value: unknown): string => {
        bind.push(value);
        return `$${bind.length}`;
      };
      where.push(`e."status" = ${param(q.status)}`);
      if (q.source !== undefined) where.push(`e."source" = ${param(q.source)}`);
      if (q.tenantId !== undefined) where.push(`e."tenantId" = ${param(q.tenantId)}`);
      if (q.withoutTenant === true) where.push(`e."tenantId" IS NULL`);
      if (q.search !== undefined) {
        const needle = param(q.search.toLowerCase());
        where.push(
          `position(${needle} in lower(e."errorType" || ' ' || e."message" || ' ' || COALESCE(e."route", ''))) > 0`,
        );
      }
      if (q.from !== undefined) where.push(`e."lastSeenAt" >= ${param(q.from)}::timestamptz`);
      if (q.to !== undefined) where.push(`e."lastSeenAt" <= ${param(q.to)}::timestamptz`);
      const clause = `WHERE ${where.join(" AND ")}`;
      const from = `FROM "ErrorLog" e LEFT JOIN "Tenant" t ON t."id" = e."tenantId"`;
      const [count] = await query<{ total: number }>(
        `SELECT count(*)::int AS "total" ${from} ${clause}`,
        bind,
      );
      const direction = q.order === "asc" ? "ASC" : "DESC";
      const limit = param(q.pageSize);
      const offset = param((q.page - 1) * q.pageSize);
      const rows = await query<ErrorRow>(
        `SELECT ${ERROR_COLUMNS} ${from} ${clause}
         ORDER BY ${ERROR_SORT[q.sort]} ${direction}, e."id" ${direction} LIMIT ${limit} OFFSET ${offset}`,
        bind,
      );
      return { rows, total: count?.total ?? 0 };
    },

    async findError(id: string): Promise<ErrorDetailRow | null> {
      const [row] = await query<ErrorDetailRow>(
        `SELECT ${ERROR_COLUMNS}, e."stack", e."browser"
         FROM "ErrorLog" e LEFT JOIN "Tenant" t ON t."id" = e."tenantId" WHERE e."id" = $1`,
        [id],
      );
      return row ?? null;
    },

    /** Ultimo cambio de estado (resolver o reabrir): sale del `AuditLog`, donde quedo la nota. */
    async lastStatusChange(id: string): Promise<LastStatusChangeRow | null> {
      const [row] = await query<LastStatusChangeRow>(
        `SELECT "after"->>'to' AS "to", "after"->>'note' AS "note", "createdAt" AS "at"
         FROM "AuditLog"
         WHERE "entity" = 'ErrorLog' AND "entityId" = $1 AND "action" IN ('admin.error.resolve', 'admin.error.reopen')
         ORDER BY "createdAt" DESC, "id" DESC LIMIT 1`,
        [id],
      );
      return row ?? null;
    },

    async listFailedJobs(
      q: OutboxFailedListQuery,
    ): Promise<{ rows: OutboxFailedRow[]; total: number }> {
      const bind: unknown[] = [];
      const where: string[] = [`j."status" = 'failed'`];
      const param = (value: unknown): string => {
        bind.push(value);
        return `$${bind.length}`;
      };
      if (q.type !== undefined) where.push(`j."type" = ${param(q.type)}`);
      if (q.tenantId !== undefined) where.push(`j."tenantId" = ${param(q.tenantId)}`);
      if (q.withoutTenant === true) where.push(`j."tenantId" IS NULL`);
      if (q.from !== undefined) where.push(`j."updatedAt" >= ${param(q.from)}::timestamptz`);
      if (q.to !== undefined) where.push(`j."updatedAt" <= ${param(q.to)}::timestamptz`);
      const clause = `WHERE ${where.join(" AND ")}`;
      const from = `FROM "OutboxJob" j LEFT JOIN "Tenant" t ON t."id" = j."tenantId"`;
      const [count] = await query<{ total: number }>(
        `SELECT count(*)::int AS "total" ${from} ${clause}`,
        bind,
      );
      const direction = q.order === "asc" ? "ASC" : "DESC";
      const limit = param(q.pageSize);
      const offset = param((q.page - 1) * q.pageSize);
      const rows = await query<OutboxFailedRow>(
        `SELECT j."id", j."type", j."tenantId", t."slug" AS "tenantSlug", j."idempotencyKey", j."attempts",
                j."lastError", j."createdAt", j."updatedAt"
         ${from} ${clause}
         ORDER BY ${OUTBOX_SORT[q.sort]} ${direction}, j."id" ${direction} LIMIT ${limit} OFFSET ${offset}`,
        bind,
      );
      return { rows, total: count?.total ?? 0 };
    },
  };
}

export type AdminOpsRepository = ReturnType<typeof createAdminOpsRepository>;
