import type {
  AdminTenantListQuery,
  DeploymentStatus,
  EmailDomainStatus,
  TenantStatus,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * Consultas del backoffice sobre el conjunto de tenants (M9-02, B1; D20). SQL crudo permitido solo aca. Todo corre en
 * la transaccion del contexto `superadmin` (`app.role = 'superadmin'` tras el 2FA): las politicas `superadmin_*` le
 * dan `Tenant`, `TenantSite`, `OnboardingRun`, `Deployment`, `ErrorLog` y `OutboxJob`. NUNCA toca `User`,
 * `Invitation` ni datos de leads (SEC-15, SEC-11): del tenant lee solo identidad, estado y configuracion tecnica.
 * Nada del request se interpola en el SQL: filtros, orden y paginado viajan como parametros o salen de listas fijas.
 */

export interface TenantListRow {
  id: string;
  slug: string;
  name: string | null;
  status: TenantStatus;
  domain: string | null;
  emailDomainStatus: EmailDomainStatus;
  wave: string | null;
  createdAt: Date;
  siteVersion: number | null;
  deployedVersion: string | null;
  lastDeploymentStatus: DeploymentStatus | null;
  onboardingSteps: unknown;
  openErrors: number;
  failedJobs: number;
}

export interface TenantListPlan {
  search: string | undefined;
  status: TenantStatus | undefined;
  /** `null` = sin filtro por plan; una lista = solo esos tenants. */
  tenantIds: readonly string[] | null;
  wave: number | undefined;
  emailDomainStatus: EmailDomainStatus | undefined;
  sort: AdminTenantListQuery["sort"];
  order: "asc" | "desc";
  limit: number;
  offset: number;
}

/** Columnas de orden permitidas (lista fija: nunca viene del request tal cual). */
const SORT_COLUMNS: Record<AdminTenantListQuery["sort"], string> = {
  createdAt: `t."createdAt"`,
  slug: `t."slug"`,
  status: `t."status"`,
};

export interface TenantHealthCounts {
  openErrors: number;
  failedJobs: number;
}

export function createAdminTenantRepository(sequelize: Sequelize) {
  function query<T extends object>(sql: string, bind: unknown[]): Promise<T[]> {
    const { transaction } = requireContext();
    return sequelize.query<T>(sql, { bind, type: QueryTypes.SELECT, transaction });
  }

  return {
    async list(plan: TenantListPlan): Promise<{ rows: TenantListRow[]; total: number }> {
      const bind: unknown[] = [];
      const where: string[] = [];
      const param = (value: unknown): string => {
        bind.push(value);
        return `$${bind.length}`;
      };
      if (plan.search !== undefined) {
        const needle = param(plan.search.toLowerCase());
        where.push(
          `(position(${needle} in lower(t."slug")) > 0
            OR position(${needle} in lower(COALESCE(t."domain", ''))) > 0
            OR position(${needle} in lower(COALESCE(s."publishedConfig"->'brand'->>'name', s."draftConfig"->'brand'->>'name', ''))) > 0)`,
        );
      }
      if (plan.status !== undefined) where.push(`t."status" = ${param(plan.status)}`);
      if (plan.tenantIds !== null) where.push(`t."id" = ANY(${param(plan.tenantIds)}::uuid[])`);
      if (plan.wave !== undefined) {
        // Nulo cuenta como la tanda 1 (el resto).
        where.push(`COALESCE(t."wave", '1') = ${param(String(plan.wave))}`);
      }
      if (plan.emailDomainStatus !== undefined) {
        where.push(`t."emailDomainStatus" = ${param(plan.emailDomainStatus)}`);
      }
      const filter = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      const from = `FROM "Tenant" t LEFT JOIN "TenantSite" s ON s."tenantId" = t."id"`;

      const [count] = await query<{ total: number }>(
        `SELECT count(*)::int AS "total" ${from} ${filter}`,
        bind,
      );
      const direction = plan.order === "asc" ? "ASC" : "DESC";
      const limit = param(plan.limit);
      const offset = param(plan.offset);
      const rows = await query<TenantListRow>(
        `SELECT t."id", t."slug", t."status", t."domain", t."emailDomainStatus", t."wave", t."createdAt",
                COALESCE(s."publishedConfig"->'brand'->>'name', s."draftConfig"->'brand'->>'name') AS "name",
                NULLIF(s."publishedVersion", 0) AS "siteVersion",
                (SELECT d."version" FROM "Deployment" d WHERE d."tenantId" = t."id" AND d."status" = 'succeeded'
                  ORDER BY d."startedAt" DESC LIMIT 1) AS "deployedVersion",
                (SELECT d."status" FROM "Deployment" d WHERE d."tenantId" = t."id"
                  ORDER BY d."startedAt" DESC LIMIT 1) AS "lastDeploymentStatus",
                (SELECT r."steps" FROM "OnboardingRun" r WHERE r."tenantId" = t."id") AS "onboardingSteps",
                (SELECT count(*)::int FROM "ErrorLog" e WHERE e."tenantId" = t."id" AND e."status" = 'open') AS "openErrors",
                (SELECT count(*)::int FROM "OutboxJob" j WHERE j."tenantId" = t."id" AND j."status" = 'failed') AS "failedJobs"
         ${from} ${filter}
         ORDER BY ${SORT_COLUMNS[plan.sort]} ${direction}, t."id" ${direction}
         LIMIT ${limit} OFFSET ${offset}`,
        bind,
      );
      return { rows, total: count?.total ?? 0 };
    },

    /** Errores abiertos y jobs fallidos del tenant (senales de salud). Solo conteos: ningun dato del error. */
    async healthCounts(tenantId: string): Promise<TenantHealthCounts> {
      const [row] = await query<TenantHealthCounts>(
        `SELECT (SELECT count(*)::int FROM "ErrorLog" WHERE "tenantId" = $1 AND "status" = 'open') AS "openErrors",
                (SELECT count(*)::int FROM "OutboxJob" WHERE "tenantId" = $1 AND "status" = 'failed') AS "failedJobs"`,
        [tenantId],
      );
      return row ?? { openErrors: 0, failedJobs: 0 };
    },

    /** Tenants que usan ese dominio (misma clave de unicidad que el indice: minusculas y sin `www.`). */
    async tenantIdsWithDomainKey(key: string): Promise<string[]> {
      const rows = await query<{ id: string }>(
        `SELECT "id" FROM "Tenant" WHERE "domain" IS NOT NULL
           AND regexp_replace(lower("domain"), '^www\\.', '') = $1`,
        [key],
      );
      return rows.map((row) => row.id);
    },
  };
}

export type AdminTenantRepository = ReturnType<typeof createAdminTenantRepository>;
