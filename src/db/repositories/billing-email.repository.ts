import type { TenantStatus } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

export interface BillingEmailRecipient {
  id: string;
  email: string;
}

export interface BillingEmailData {
  tenant: { status: TenantStatus; legalName: string | null; timezone: string };
  /** Ultimo dia cubierto (`YYYY-MM-DD`); `null` sin suscripcion o sin ciclo. */
  currentPeriodEnd: string | null;
  /** Dueño y administradores ACTIVOS del tenant (a quienes se avisa). */
  recipients: BillingEmailRecipient[];
  /** Solo `export_ready`: estado del pedido. */
  exportStatus: string | null;
}

/**
 * Lo que necesita un aviso de facturacion (M8-04): el estado del tenant, el periodo, los destinatarios y, si corresponde, el
 * estado del pedido de exportacion. Se lee en el contexto del tenant del job (la transaccion con `app.tenant_id`), con
 * `WHERE "tenantId" = $1` explicito ademas de RLS. El outbox solo trae ids: el email y el nombre salen de aca, al ejecutar.
 */
export function createBillingEmailRepository(sequelize: Sequelize) {
  return {
    async load(input: { tenantId: string; exportId?: string }): Promise<BillingEmailData> {
      const { transaction } = requireContext();
      const q = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
        sequelize.query<T>(sql, { bind, type: QueryTypes.SELECT, transaction });
      const [tenant] = await q<{
        status: TenantStatus;
        legalName: string | null;
        timezone: string;
      }>(`SELECT "status", "legalName", "timezone" FROM "Tenant" WHERE "id" = $1`, [
        input.tenantId,
      ]);
      if (!tenant) throw new Error("tenant inexistente");
      const [subscription] = await q<{ end: string | null }>(
        `SELECT "currentPeriodEnd"::text AS "end" FROM "Subscription" WHERE "tenantId" = $1`,
        [input.tenantId],
      );
      const recipients = await q<BillingEmailRecipient>(
        `SELECT "id", "email" FROM "User"
          WHERE "tenantId" = $1 AND "role" IN ('owner','admin') AND "isActive" = true
          ORDER BY "role", "id"`,
        [input.tenantId],
      );
      let exportStatus: string | null = null;
      if (input.exportId) {
        const [row] = await q<{ status: string }>(
          `SELECT "status" FROM "DataExport" WHERE "tenantId" = $1 AND "id" = $2`,
          [input.tenantId, input.exportId],
        );
        exportStatus = row?.status ?? "missing";
      }
      return {
        tenant,
        currentPeriodEnd: subscription?.end ?? null,
        recipients,
        exportStatus,
      };
    },
  };
}

export type BillingEmailRepository = ReturnType<typeof createBillingEmailRepository>;
