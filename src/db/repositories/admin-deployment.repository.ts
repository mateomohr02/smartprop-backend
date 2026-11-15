import type { DeploymentListQuery, DeploymentStatus, ReleaseBranch } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * Lectura de `Deployment` para el backoffice (M9-02, L10; D20). La escritura la hace el script de platform con el
 * rol `migrator`: la API no tiene endpoints de CI. Contexto `superadmin` (politica `superadmin_read`); del tenant solo
 * se lee el `slug` para mostrarlo.
 */
export interface DeploymentRow {
  id: string;
  tenantId: string;
  tenantSlug: string;
  version: string;
  branch: ReleaseBranch;
  wave: number;
  status: DeploymentStatus;
  startedAt: Date;
  finishedAt: Date | null;
  smoke: unknown;
  rolledBackTo: string | null;
}

/** La rama sale de la tanda (`releaseBranchForWave`): 0 = main, 1 = release. */
const BRANCH_SQL = `(CASE WHEN d."wave" = 0 THEN 'main' ELSE 'release' END)`;

const COLUMNS = `d."id", d."tenantId", t."slug" AS "tenantSlug", d."version", ${BRANCH_SQL} AS "branch", d."wave", d."status",
  d."startedAt", d."finishedAt", d."smoke", d."rolledBackTo"`;

export function createAdminDeploymentRepository(sequelize: Sequelize) {
  function query<T extends object>(sql: string, bind: unknown[]): Promise<T[]> {
    const { transaction } = requireContext();
    return sequelize.query<T>(sql, { bind, type: QueryTypes.SELECT, transaction });
  }

  return {
    async list(
      filter: Pick<DeploymentListQuery, "version" | "status" | "branch" | "tenantId" | "order">,
      page: { limit: number; offset: number },
    ): Promise<{ rows: DeploymentRow[]; total: number }> {
      const bind: unknown[] = [];
      const where: string[] = [];
      const param = (value: unknown): string => {
        bind.push(value);
        return `$${bind.length}`;
      };
      if (filter.version !== undefined) where.push(`d."version" = ${param(filter.version)}`);
      if (filter.status !== undefined) where.push(`d."status" = ${param(filter.status)}`);
      if (filter.branch !== undefined) where.push(`${BRANCH_SQL} = ${param(filter.branch)}`);
      if (filter.tenantId !== undefined) where.push(`d."tenantId" = ${param(filter.tenantId)}`);
      const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      const from = `FROM "Deployment" d JOIN "Tenant" t ON t."id" = d."tenantId"`;
      const [count] = await query<{ total: number }>(
        `SELECT count(*)::int AS "total" ${from} ${clause}`,
        bind,
      );
      const direction = filter.order === "asc" ? "ASC" : "DESC";
      const limit = param(page.limit);
      const offset = param(page.offset);
      const rows = await query<DeploymentRow>(
        `SELECT ${COLUMNS} ${from} ${clause}
         ORDER BY d."startedAt" ${direction}, d."id" ${direction} LIMIT ${limit} OFFSET ${offset}`,
        bind,
      );
      return { rows, total: count?.total ?? 0 };
    },

    /** El ultimo despliegue del tenant (por inicio), o `null` si nunca se desplego. */
    async latestForTenant(tenantId: string): Promise<DeploymentRow | null> {
      const [row] = await query<DeploymentRow>(
        `SELECT ${COLUMNS} FROM "Deployment" d JOIN "Tenant" t ON t."id" = d."tenantId"
         WHERE d."tenantId" = $1 ORDER BY d."startedAt" DESC, d."id" DESC LIMIT 1`,
        [tenantId],
      );
      return row ?? null;
    },
  };
}

export type AdminDeploymentRepository = ReturnType<typeof createAdminDeploymentRepository>;
