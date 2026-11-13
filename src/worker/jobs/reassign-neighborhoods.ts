import { QueryTypes, type Sequelize } from "sequelize";
import { TenantModel } from "../../db/models/tenant.model.js";
import { assertIdentifier } from "../../db/repositories/catalog-admin.repository.js";
import type { CatalogReference } from "../../modules/catalog/catalog-references.js";
import { enqueueRevalidation } from "../../modules/listing/listing.revalidation.js";
import type { Clock } from "../../shared/clock/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { sanitizeError } from "../../shared/outbox/index.js";
import {
  requireContext,
  withSystemContext,
  withTenantContext,
} from "../../shared/tenancy/index.js";

export interface ReassignDeps {
  sequelize: Sequelize;
  /** Referencias de tablas de tenant (`CatalogReferenceRegistry.tenantReferences()`). */
  references: readonly CatalogReference[];
  logger?: RunnerLogger;
}

export interface ReassignSummary {
  tenants: number;
  /** Filas movidas por tabla, sumadas entre tenants. */
  reassigned: Record<string, number>;
  /** Tenants cuya pasada fallo (se registra y se sigue con el resto). */
  tenantErrors: number;
}

/**
 * REASIGNACION POR TENANT tras una fusion de barrios (D9, L13). La fusion (superadmin) deja el origen como alias
 * (`Neighborhood.aliasOfId`) y NO toca tablas de tenant: bajo D20 el superadmin no puede escribirlas. Este job
 * (cron `catalog-reassign`) lo completa: `system` solo LISTA los tenants y cada uno se procesa en SU transaccion
 * con `SET LOCAL app.tenant_id`, haciendo el `UPDATE` bajo RLS (solo filas de ese tenant).
 *
 * Es CONVERGENTE e idempotente: "todo inmueble cuyo barrio sea un alias pasa al destino". Una segunda pasada no
 * encuentra nada; y si una edicion concurrente dejo un inmueble apuntando al alias recien fusionado (carrera
 * fusionar↔editar), la proxima pasada lo corrige (mientras tanto el alias resuelve igual: `COALESCE(aliasOfId, id)`).
 * El `UPDATE` re-evalua la fila bloqueada: si una edicion cambio el barrio a otro, no lo pisa.
 *
 * Para los inmuebles movidos con publicaciones fuera del borrador encola (misma transaccion) la revalidacion
 * del sitio: la ficha cambia de barrio. El job no guarda datos personales ni lee nada fuera del tenant.
 */
export async function reassignMergedNeighborhoods(
  deps: ReassignDeps,
  clock: Clock,
  options: { tenantIds?: readonly string[] } = {},
): Promise<ReassignSummary> {
  const { sequelize, references, logger } = deps;
  const summary: ReassignSummary = { tenants: 0, reassigned: {}, tenantErrors: 0 };
  for (const reference of references) {
    assertIdentifier(reference.table, "tabla");
    assertIdentifier(reference.column, "columna");
    summary.reassigned[reference.table] = 0;
  }
  if (references.length === 0) return summary;

  const all = await withSystemContext(sequelize, async () => {
    const tenants = await TenantModel.findAll({ attributes: ["id"], order: [["id", "ASC"]] });
    return tenants.map((tenant) => tenant.id);
  });
  const only = options.tenantIds ? new Set(options.tenantIds) : undefined;
  const tenantIds = only ? all.filter((id) => only.has(id)) : all;
  summary.tenants = tenantIds.length;

  for (const tenantId of tenantIds) {
    try {
      const moved = await withTenantContext(sequelize, tenantId, async () => {
        const { transaction } = requireContext();
        const counts: Record<string, number> = {};
        for (const reference of references) {
          const rows = await sequelize.query<{ id: string }>(
            `UPDATE "${reference.table}" AS t SET "${reference.column}" = n."aliasOfId", "updatedAt" = now()
             FROM "Neighborhood" AS n
             WHERE t."${reference.column}" = n."id" AND n."aliasOfId" IS NOT NULL AND t."tenantId" = $1::uuid
             RETURNING t."id"`,
            { bind: [tenantId], type: QueryTypes.SELECT, transaction },
          );
          counts[reference.table] = rows.length;
          if (reference.revalidates === "property" && rows.length > 0) {
            const live = await sequelize.query<{ propertyId: string }>(
              `SELECT DISTINCT "propertyId" FROM "Listing"
               WHERE "tenantId" = $1::uuid AND "propertyId" = ANY($2::uuid[]) AND "status" <> 'draft'`,
              { bind: [tenantId, rows.map((row) => row.id)], type: QueryTypes.SELECT, transaction },
            );
            for (const { propertyId } of live) {
              await enqueueRevalidation({ propertyId, event: "property.updated" }, clock);
            }
          }
        }
        return counts;
      });
      for (const [table, count] of Object.entries(moved)) {
        summary.reassigned[table] = (summary.reassigned[table] ?? 0) + count;
      }
    } catch (error) {
      summary.tenantErrors += 1;
      logger?.error({ tenantId, error: sanitizeError(error) }, "catalog-reassign tenant failed");
    }
  }
  return summary;
}
