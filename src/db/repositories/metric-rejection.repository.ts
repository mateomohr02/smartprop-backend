import type { DayKey } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * Suma rechazos al contador `MetricRejection` (una fila por tenant, dia UTC y motivo; sin ningun dato del visitante).
 * Corre en la transaccion del contexto de UN tenant. Los rechazos del formulario de leads (L03) no tienen capa de D3.
 */
export interface MetricRejectionRepository {
  add(tenantId: string, day: DayKey, reason: string, count: number): Promise<void>;
}

export function createMetricRejectionRepository(sequelize: Sequelize): MetricRejectionRepository {
  return {
    async add(tenantId, day, reason, count) {
      await sequelize.query(
        `INSERT INTO "MetricRejection" ("tenantId", "day", "reason", "layer", "count")
         VALUES ($1::uuid, $2::date, $3, NULL, $4::integer)
         ON CONFLICT ("tenantId", "day", "reason")
         DO UPDATE SET "count" = "MetricRejection"."count" + EXCLUDED."count", "updatedAt" = now()`,
        {
          bind: [tenantId, day, reason, count],
          type: QueryTypes.INSERT,
          transaction: requireContext().transaction,
        },
      );
    },
  };
}
