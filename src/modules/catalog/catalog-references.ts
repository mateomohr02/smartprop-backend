import {
  assertIdentifier,
  type CatalogAdminRepository,
  type ReferenceTarget,
} from "../../db/repositories/catalog-admin.repository.js";

/**
 * Registro extensible de referencias a `Neighborhood` (D9: "la fusion reasigna todas las referencias").
 * Cada tabla que apunte a un barrio (`Property.neighborhoodId` en M3, resumenes de metricas, busquedas) se
 * registra UNA vez al armar sus rutas y la fusion las reasigna sin conocer a los demas modulos:
 *
 * ```ts
 * references.register({ table: "Property", column: "neighborhoodId" });
 * ```
 *
 * Reglas:
 * - Una referencia por tabla (la clave de `reassigned` en la respuesta es el nombre de la tabla).
 * - Los identificadores se validan al registrar (solo `[A-Za-z][A-Za-z0-9_]*`): nunca vienen de un request.
 * - La reasignacion corre DENTRO de la transaccion de la fusion (mismo contexto `superadmin`): si falla,
 *   el alias tampoco queda.
 * - Hoy no hay ninguna tabla que referencie barrios: el registro de produccion arranca vacio.
 */
export interface CatalogReference extends ReferenceTarget {
  /** Texto para el README/diagnostico; no se expone en ninguna respuesta. */
  description?: string;
}

export interface CatalogReferenceRegistry {
  register(reference: CatalogReference): void;
  list(): readonly CatalogReference[];
  /** Reasigna todas las referencias del origen al destino y devuelve las filas movidas por tabla. */
  reassign(
    repository: Pick<CatalogAdminRepository, "reassignReference">,
    sourceId: string,
    targetId: string,
  ): Promise<Record<string, number>>;
}

export function createCatalogReferenceRegistry(): CatalogReferenceRegistry {
  const references = new Map<string, CatalogReference>();
  return {
    register(reference) {
      assertIdentifier(reference.table, "tabla");
      assertIdentifier(reference.column, "columna");
      if (references.has(reference.table)) {
        throw new Error(`La tabla ${reference.table} ya registro su referencia a Neighborhood`);
      }
      references.set(reference.table, { ...reference });
    },
    list() {
      return [...references.values()];
    },
    async reassign(repository, sourceId, targetId) {
      const reassigned: Record<string, number> = {};
      for (const reference of references.values()) {
        reassigned[reference.table] = await repository.reassignReference(
          reference,
          sourceId,
          targetId,
        );
      }
      return reassigned;
    },
  };
}
