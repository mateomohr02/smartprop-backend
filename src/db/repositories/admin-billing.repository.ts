import type {
  AdminSubscriptionSummaryDto,
  FeatureKey,
  PlanSlug,
  TenantFeatureDto,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * Lo que el backoffice necesita de planes y features (M9-02): resumen de la suscripcion, snapshot de features y
 * add-ons (`TenantFeature`). Las tablas `Plan`, `Subscription` y `TenantFeature` son de M8 (migracion 026): este
 * puerto aisla al backoffice de ellas. Todo corre en la transaccion del contexto `superadmin` (politicas
 * `superadmin_read` de M8; la escritura de `TenantFeature` es de la migracion 033).
 */
export interface SubscriptionInfo {
  summary: AdminSubscriptionSummaryDto;
  /** `Subscription.featuresSnapshot` crudo: `featuresFromSnapshot` lo lee de forma tolerante. */
  featuresSnapshot: unknown;
}

export interface AdminBillingSource {
  /** Plan de cada tenant dado (los que no tienen suscripcion no aparecen). */
  planSlugs(tenantIds: readonly string[]): Promise<Map<string, PlanSlug>>;
  /** Tenants con una suscripcion de ese plan (filtro de la lista). */
  tenantIdsWithPlan(planSlug: PlanSlug): Promise<string[]>;
  findSubscription(tenantId: string): Promise<SubscriptionInfo | null>;
  listFeatureOverrides(tenantId: string): Promise<TenantFeatureDto[]>;
  /**
   * Reemplaza los add-ons y features a medida del tenant por la lista dada (las filas `source = 'plan'` no se
   * tocan). Devuelve `false` si el backoffice no puede escribirlas (M8 todavia no esta desplegado).
   */
  replaceFeatureOverrides(
    tenantId: string,
    rows: ReadonlyArray<{
      featureKey: FeatureKey;
      enabled: boolean;
      source: "addon" | "custom";
      config: Record<string, string | number | boolean | null>;
    }>,
  ): Promise<boolean>;
}

/**
 * Sin M8 (tablas ausentes) el backoffice funciona igual: nadie tiene plan ni features y no se pueden escribir
 * add-ons. Es la tolerancia de *expand/contract* (D4) frente a una base que todavia no tiene las tablas.
 */
export function createSqlAdminBillingSource(sequelize: Sequelize): AdminBillingSource {
  let tablesPresent = false;

  async function present(): Promise<boolean> {
    if (tablesPresent) return true;
    const rows = await query<{ ok: boolean }>(
      `SELECT (to_regclass('public."Plan"') IS NOT NULL
               AND to_regclass('public."Subscription"') IS NOT NULL
               AND to_regclass('public."TenantFeature"') IS NOT NULL) AS ok`,
      [],
    );
    tablesPresent = rows[0]?.ok === true;
    return tablesPresent;
  }

  function query<T extends object>(sql: string, bind: unknown[]): Promise<T[]> {
    const { transaction } = requireContext();
    return sequelize.query<T>(sql, { bind, type: QueryTypes.SELECT, transaction });
  }

  return {
    async planSlugs(tenantIds) {
      const out = new Map<string, PlanSlug>();
      if (tenantIds.length === 0 || !(await present())) return out;
      const rows = await query<{ tenantId: string; slug: PlanSlug }>(
        `SELECT s."tenantId", p."slug" FROM "Subscription" s JOIN "Plan" p ON p."id" = s."planId"
         WHERE s."tenantId" = ANY($1::uuid[])`,
        [tenantIds],
      );
      for (const row of rows) out.set(row.tenantId, row.slug);
      return out;
    },

    async tenantIdsWithPlan(planSlug) {
      if (!(await present())) return [];
      const rows = await query<{ tenantId: string }>(
        `SELECT s."tenantId" FROM "Subscription" s JOIN "Plan" p ON p."id" = s."planId" WHERE p."slug" = $1`,
        [planSlug],
      );
      return rows.map((row) => row.tenantId);
    },

    async findSubscription(tenantId) {
      if (!(await present())) return null;
      const rows = await query<{
        planSlug: PlanSlug;
        status: AdminSubscriptionSummaryDto["status"];
        billingCycle: AdminSubscriptionSummaryDto["billingCycle"];
        amount: number;
        currency: AdminSubscriptionSummaryDto["price"]["currency"];
        paymentProvider: AdminSubscriptionSummaryDto["paymentProvider"];
        currentPeriodEnd: string | null;
        featuresSnapshot: unknown;
      }>(
        `SELECT p."slug" AS "planSlug", s."status", s."billingCycle", s."priceSnapshot" AS "amount", s."currency",
                s."paymentProvider", to_char(s."currentPeriodEnd", 'YYYY-MM-DD') AS "currentPeriodEnd",
                s."featuresSnapshot"
         FROM "Subscription" s JOIN "Plan" p ON p."id" = s."planId" WHERE s."tenantId" = $1`,
        [tenantId],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        summary: {
          planSlug: row.planSlug,
          status: row.status,
          billingCycle: row.billingCycle,
          price: { amount: row.amount, currency: row.currency },
          paymentProvider: row.paymentProvider,
          currentPeriodEnd: row.currentPeriodEnd,
        },
        featuresSnapshot: row.featuresSnapshot,
      };
    },

    async listFeatureOverrides(tenantId) {
      if (!(await present())) return [];
      return query<TenantFeatureDto>(
        `SELECT "featureKey", "enabled", "source", "config" FROM "TenantFeature"
         WHERE "tenantId" = $1 ORDER BY "featureKey"`,
        [tenantId],
      );
    },

    async replaceFeatureOverrides(tenantId, rows) {
      if (!(await present())) return false;
      const keys = rows.map((row) => row.featureKey);
      const { transaction } = requireContext();
      await sequelize.query(
        `DELETE FROM "TenantFeature" WHERE "tenantId" = $1 AND "source" <> 'plan' AND NOT ("featureKey" = ANY($2::text[]))`,
        { bind: [tenantId, keys], transaction },
      );
      for (const row of rows) {
        await sequelize.query(
          `INSERT INTO "TenantFeature" ("tenantId", "featureKey", "enabled", "source", "config")
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT ("tenantId", "featureKey")
           DO UPDATE SET "enabled" = EXCLUDED."enabled", "source" = EXCLUDED."source",
                         "config" = EXCLUDED."config", "updatedAt" = now()`,
          {
            bind: [tenantId, row.featureKey, row.enabled, row.source, JSON.stringify(row.config)],
            transaction,
          },
        );
      }
      return true;
    },
  };
}
