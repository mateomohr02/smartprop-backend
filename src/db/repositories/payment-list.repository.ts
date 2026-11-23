import {
  PAYMENT_TABLE_COLUMNS,
  type BillingCurrency,
  type PaymentStatus,
  type TableFilters,
  type TableSort,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { createBinder, createTableSql, type SqlDictionary } from "../table-query.sql.js";

/**
 * Historial de pagos del panel (P8) con orden y filtros por columna (D40). SQL crudo permitido solo aca. Corre en la
 * transaccion del contexto (RLS) y lleva `tenantId = $1` explicito (el del contexto). Nada del cliente se interpola:
 * el campo de orden/filtro solo busca en `PAYMENT_SQL_COLUMNS`.
 */

export const PAYMENT_SQL_COLUMNS: SqlDictionary = {
  status: { expr: `p."status"` },
  reference: { expr: `p."providerPaymentId"` },
  createdAt: { expr: `p."createdAt"` },
  paidAt: { expr: `p."paidAt"` },
};

export interface PaymentListPlan {
  sorts: readonly TableSort[];
  filters: TableFilters<typeof PAYMENT_TABLE_COLUMNS>;
  timeZone: string;
  limit: number;
  offset: number;
}

export interface PaymentListRow {
  id: string;
  status: PaymentStatus;
  amount: number;
  currency: BillingCurrency;
  providerPaymentId: string;
  paidAt: Date | null;
  createdAt: Date;
}

export interface PaymentListSql {
  countSql: string;
  countBind: unknown[];
  rowsSql: string;
  rowsBind: unknown[];
}

/** Arma las dos consultas (pura, probable sin base). `$1` es siempre el tenant. */
export function buildPaymentList(tenantId: string, plan: PaymentListPlan): PaymentListSql {
  const { bind, param } = createBinder([tenantId]);
  const table = createTableSql({
    columns: PAYMENT_TABLE_COLUMNS,
    dictionary: PAYMENT_SQL_COLUMNS,
    param,
    bind,
    timeZone: plan.timeZone,
  });
  const conditions = [`p."tenantId" = $1::uuid`, ...table.filters(plan.filters)];
  const countBind = bind.slice();
  const orderBy = table.order(plan.sorts, `p."id"`);
  const where = conditions.join(" AND ");
  return {
    countSql: `SELECT count(*)::text AS total FROM "Payment" p WHERE ${where}`,
    countBind,
    rowsSql: `SELECT p."id", p."status", p."amount", p."currency", p."providerPaymentId", p."paidAt", p."createdAt"
         FROM "Payment" p
         WHERE ${where}
         ORDER BY ${orderBy}
         LIMIT ${String(Math.trunc(plan.limit))} OFFSET ${String(Math.trunc(plan.offset))}`,
    rowsBind: bind,
  };
}

export function createPaymentListRepository(sequelize: Sequelize) {
  const query = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  return {
    /** Una pagina del historial de pagos del tenant y el total con los mismos filtros. */
    async list(plan: PaymentListPlan): Promise<{ rows: PaymentListRow[]; total: number }> {
      const built = buildPaymentList(requireTenantId(), plan);
      const total = await query<{ total: string }>(built.countSql, built.countBind);
      const rows = await query<PaymentListRow>(built.rowsSql, built.rowsBind);
      return { rows, total: Number(total[0]?.total ?? 0) };
    },
  };
}

export type PaymentListRepository = ReturnType<typeof createPaymentListRepository>;
