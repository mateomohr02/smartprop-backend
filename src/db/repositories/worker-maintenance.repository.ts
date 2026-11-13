import { QueryTypes, type Sequelize } from "sequelize";
import type { CatalogReference } from "../../modules/catalog/catalog-references.js";
import { requireContext } from "../../shared/tenancy/index.js";
import { assertIdentifier } from "./catalog-admin.repository.js";

/**
 * SQL de los jobs de mantenimiento del worker (reasignacion de barrios fusionados, barrido de huerfanos de
 * medios). TODO corre en la transaccion del contexto de UN tenant (`app.tenant_id` fijado: RLS filtra) y ademas
 * cada sentencia filtra por `tenantId`. Todo dato viaja como parametro `$n`; los identificadores de tabla y
 * columna los registra el codigo (nunca un request) y se validan antes de interpolarlos.
 */
export interface WorkerMaintenanceRepository {
  /**
   * Mueve `reference.column` del tenant de cada barrio que es un alias (`aliasOfId`) a su destino. Devuelve los
   * ids de las filas movidas. El `UPDATE` re-evalua la fila bloqueada: no pisa una edicion concurrente.
   */
  reassignAliasedNeighborhoods(tenantId: string, reference: CatalogReference): Promise<string[]>;
  /** De `propertyIds`, los inmuebles del tenant con alguna publicacion fuera del borrador. */
  propertiesWithPublicListings(tenantId: string, propertyIds: readonly string[]): Promise<string[]>;
  /** De `cloudinaryIds`, los que tienen fila en `PropertyMedia` del tenant. */
  registeredCloudinaryIds(tenantId: string, cloudinaryIds: readonly string[]): Promise<Set<string>>;
}

export function createWorkerMaintenanceRepository(
  sequelize: Sequelize,
): WorkerMaintenanceRepository {
  const select = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  return {
    async reassignAliasedNeighborhoods(tenantId, reference) {
      const table = assertIdentifier(reference.table, "tabla");
      const column = assertIdentifier(reference.column, "columna");
      const rows = await select<{ id: string }>(
        `UPDATE "${table}" AS t SET "${column}" = n."aliasOfId", "updatedAt" = now()
         FROM "Neighborhood" AS n
         WHERE t."${column}" = n."id" AND n."aliasOfId" IS NOT NULL AND t."tenantId" = $1::uuid
         RETURNING t."id"`,
        [tenantId],
      );
      return rows.map((row) => row.id);
    },

    async propertiesWithPublicListings(tenantId, propertyIds) {
      const rows = await select<{ propertyId: string }>(
        `SELECT DISTINCT "propertyId" FROM "Listing"
         WHERE "tenantId" = $1::uuid AND "propertyId" = ANY($2::uuid[]) AND "status" <> 'draft'`,
        [tenantId, [...propertyIds]],
      );
      return rows.map((row) => row.propertyId);
    },

    async registeredCloudinaryIds(tenantId, cloudinaryIds) {
      const rows = await select<{ cloudinaryId: string }>(
        `SELECT "cloudinaryId" FROM "PropertyMedia"
         WHERE "tenantId" = $1::uuid AND "cloudinaryId" = ANY($2::text[])`,
        [tenantId, [...cloudinaryIds]],
      );
      return new Set(rows.map((row) => row.cloudinaryId));
    },
  };
}
