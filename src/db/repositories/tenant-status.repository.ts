import type { TenantStatus } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { withSystemContext } from "../../shared/tenancy/index.js";

export interface TenantStatusRow {
  status: TenantStatus;
  timezone: string;
}

/**
 * Cambio de `Tenant.status` por un pago confirmado (L11, M8-03). Lo hace el rol `system` (D20, segunda ampliacion):
 * la politica `system_update` de `Tenant` y el trigger `tenant_protect_columns` le permiten actualizar SOLO `status` y
 * `updatedAt` (la 010). El guard del ORM no admite que `system` escriba un modelo, asi que es SQL crudo, acotado:
 *  - siempre `WHERE "id" = $1` (un tenant) y `AND "status" = <el leido>` (no pisa un cambio concurrente);
 *  - la decision (`decide`) la toma el servicio con las funciones puras de `@smartprop/shared` sobre el estado leido en
 *    la MISMA transaccion.
 * Devuelve el estado nuevo o `null` si no cambio nada.
 */
export function createTenantStatusRepository(sequelize: Sequelize) {
  return {
    transition(
      tenantId: string,
      decide: (tenant: TenantStatusRow) => TenantStatus | null,
    ): Promise<TenantStatus | null> {
      return withSystemContext(sequelize, async ({ transaction }) => {
        const rows = await sequelize.query<TenantStatusRow>(
          `SELECT "status", "timezone" FROM "Tenant" WHERE "id" = $1`,
          { bind: [tenantId], type: QueryTypes.SELECT, transaction },
        );
        const current = rows[0];
        if (!current) return null;
        const next = decide(current);
        if (next === null || next === current.status) return null;
        const [, meta] = await sequelize.query(
          `UPDATE "Tenant" SET "status" = $2, "updatedAt" = now() WHERE "id" = $1 AND "status" = $3`,
          { bind: [tenantId, next, current.status], transaction },
        );
        return (meta as { rowCount: number }).rowCount === 1 ? next : null;
      });
    },
  };
}

export type TenantStatusRepository = ReturnType<typeof createTenantStatusRepository>;
