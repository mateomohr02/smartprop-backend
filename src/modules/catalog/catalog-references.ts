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
 * - El registro se crea vacio; `createDefaultCatalogReferenceRegistry` trae las de produccion (`Property`, de tenant).
 * - La fusion SOLO reasigna tablas `global` (sin RLS forzado). La fusion corre como superadmin y la politica
 *   `tenant_isolation` no le concede nada (D20): un `UPDATE` sobre una tabla de tenant afectaria 0 filas SIN
 *   error. Por eso `reassign` consulta `pg_class.relforcerowsecurity` y rechaza (error, rollback de la fusion)
 *   cualquier tabla con RLS forzado. Para tablas de tenant (`Property.neighborhoodId`) la reasignacion se hara
 *   POR TENANT desde el worker: un job por tenant, con ids, que abre su transaccion con
 *   `SET LOCAL app.tenant_id` y hace el `UPDATE` bajo RLS. Mientras tanto el alias resuelve igual, via
 *   `COALESCE(aliasOfId, id)`.
 * - Tablas de sistema, auditoria o autenticacion nunca se registran (`FORBIDDEN_TABLES`).
 */
export interface CatalogReference extends ReferenceTarget {
  /** Texto para el README/diagnostico; no se expone en ninguna respuesta. */
  description?: string;
  /**
   * `global` (por defecto): tabla sin RLS forzado, la reasigna la fusion en su propia transaccion.
   * `tenant`: tabla de tenant (RLS forzado): la fusion NO la toca; la reasigna el worker, una transaccion por
   * tenant con su `app.tenant_id` (`worker/jobs/reassign-neighborhoods.ts`).
   */
  scope?: "global" | "tenant";
  /**
   * Solo con `scope: "tenant"`: `"property"` indica que las filas son inmuebles (`id` = `propertyId`) y que,
   * tras reasignarlas, hay que revalidar el sitio de los que tienen publicaciones fuera del borrador.
   */
  revalidates?: "property";
}

/**
 * Referencias de produccion (se registran al armar las rutas de backoffice y las usa el worker).
 * `Property.neighborhoodId` es de tenant: la reasigna el worker tras cada fusion (M3-05).
 */
export const DEFAULT_CATALOG_REFERENCES: readonly CatalogReference[] = [
  {
    table: "Property",
    column: "neighborhoodId",
    scope: "tenant",
    revalidates: "property",
    description: "Barrio del inmueble",
  },
];

/** Tablas que jamas pueden ser una referencia reasignable (sistema, auditoria, autenticacion, catalogos). */
export const FORBIDDEN_TABLES: readonly string[] = [
  "Neighborhood",
  "Locality",
  "Department",
  "Province",
  "Country",
  "PropertyType",
  "Amenity",
  "RoomType",
  "AuditLog",
  "ErrorLog",
  "OutboxJob",
  "RefreshToken",
  "PasswordResetToken",
  "Invitation",
  "User",
  "Tenant",
  "LoginRateLimit",
  "SequelizeMeta",
];

export class CatalogReferenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogReferenceError";
  }
}

export interface CatalogReferenceRegistry {
  register(reference: CatalogReference): void;
  list(): readonly CatalogReference[];
  /** Referencias de tablas de tenant: las reasigna el worker por tenant, no la fusion. */
  tenantReferences(): readonly CatalogReference[];
  /** Reasigna todas las referencias del origen al destino y devuelve las filas movidas por tabla. */
  reassign(
    repository: Pick<CatalogAdminRepository, "reassignReference" | "inspectReferenceTable">,
    sourceId: string,
    targetId: string,
  ): Promise<Record<string, number>>;
}

/** Registro de produccion: ya trae las referencias por defecto (`Property.neighborhoodId`, de tenant). */
export function createDefaultCatalogReferenceRegistry(): CatalogReferenceRegistry {
  return createCatalogReferenceRegistry(DEFAULT_CATALOG_REFERENCES);
}

export function createCatalogReferenceRegistry(
  initial: readonly CatalogReference[] = [],
): CatalogReferenceRegistry {
  const references = new Map<string, CatalogReference>();
  function add(reference: CatalogReference): void {
    assertIdentifier(reference.table, "tabla");
    assertIdentifier(reference.column, "columna");
    if (FORBIDDEN_TABLES.some((t) => t.toLowerCase() === reference.table.toLowerCase())) {
      throw new CatalogReferenceError(
        `La tabla ${reference.table} es de sistema, auditoria, autenticacion o catalogo: no puede ser una referencia a Neighborhood`,
      );
    }
    if (references.has(reference.table)) {
      throw new Error(`La tabla ${reference.table} ya registro su referencia a Neighborhood`);
    }
    references.set(reference.table, { ...reference });
  }
  const registry: CatalogReferenceRegistry = {
    register: add,
    list() {
      return [...references.values()];
    },
    tenantReferences() {
      return [...references.values()].filter((reference) => reference.scope === "tenant");
    },
    async reassign(repository, sourceId, targetId) {
      const globals = [...references.values()].filter((reference) => reference.scope !== "tenant");
      // Primero se valida TODO (nada se toca si una referencia no es admisible).
      for (const reference of globals) {
        const info = await repository.inspectReferenceTable(reference);
        if (!info.exists || !info.columnIsUuid) {
          throw new CatalogReferenceError(
            `La referencia ${reference.table}.${reference.column} no existe o su columna no es uuid`,
          );
        }
        if (info.forceRowSecurity) {
          throw new CatalogReferenceError(
            `La tabla ${reference.table} tiene RLS forzado: el superadmin no puede reasignarla en la fusion; ` +
              "las tablas de tenant se reasignan por tenant desde el worker (SET LOCAL app.tenant_id)",
          );
        }
      }
      const reassigned: Record<string, number> = {};
      for (const reference of globals) {
        reassigned[reference.table] = await repository.reassignReference(
          reference,
          sourceId,
          targetId,
        );
      }
      return reassigned;
    },
  };
  for (const reference of initial) add(reference);
  return registry;
}
