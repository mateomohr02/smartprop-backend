import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";

/**
 * Acceso SQL de los inmuebles: el listado del panel con busqueda por direccion. SQL crudo permitido solo
 * aca. Corre en la transaccion del contexto (RLS filtra por tenant) y lleva `tenantId = $1` explicito, con
 * el del contexto. El texto y los filtros viajan como parametros: nada del usuario se interpola.
 */

export const PROPERTY_SORT_COLUMNS = {
  createdAt: 'p."createdAt"',
  updatedAt: 'p."updatedAt"',
} as const;

export interface PropertySearchPlan {
  q?: string | undefined;
  propertyTypeId?: string | undefined;
  localityId?: string | undefined;
  sort: keyof typeof PROPERTY_SORT_COLUMNS;
  order: "asc" | "desc";
  limit: number;
  offset: number;
}

export interface PropertySearchRow {
  id: string;
  propertyTypeId: string;
  localityId: string | null;
  neighborhoodId: string | null;
  address: string;
  coveredM2: number | null;
  totalM2: number | null;
  bedrooms: number | null;
  bathrooms: number | null;
  coverCloudinaryId: string | null;
  updatedAt: Date;
}

/** Arma el WHERE y los parametros del listado (pura, probable sin base). `$1` es siempre el tenant. */
export function buildPropertyFilter(
  tenantId: string,
  plan: PropertySearchPlan,
): { where: string; bind: unknown[] } {
  const bind: unknown[] = [tenantId];
  const param = (value: unknown, cast: string): string => {
    bind.push(value);
    return `$${String(bind.length)}::${cast}`;
  };
  const conditions = [`p."tenantId" = $1::uuid`];
  if (plan.propertyTypeId) {
    conditions.push(`p."propertyTypeId" = ${param(plan.propertyTypeId, "uuid")}`);
  }
  if (plan.localityId) conditions.push(`p."localityId" = ${param(plan.localityId, "uuid")}`);
  if (plan.q) {
    // Direccion tolerante a acentos, mayusculas y tipeos (misma normalizacion que el catalogo): contiene el
    // termino, o una de sus palabras se parece (`<%`, apoyado por el indice GIN trigram). Tambien el titulo.
    const term = `catalog_norm(${param(plan.q, "text")})`;
    conditions.push(`(
      strpos(p."addressNorm", ${term}) > 0
      OR ${term} <% p."addressNorm"
      OR EXISTS (
        SELECT 1 FROM "Listing" l JOIN "ListingTranslation" t
          ON t."listingId" = l."id" AND t."tenantId" = l."tenantId"
        WHERE l."propertyId" = p."id" AND l."tenantId" = p."tenantId"
          AND strpos(catalog_norm(t."title"), ${term}) > 0
      )
    )`);
  }
  return { where: conditions.join(" AND "), bind };
}

export function createPropertyRepository(sequelize: Sequelize) {
  const query = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  return {
    /** Una pagina de la cartera de inmuebles y el total con los mismos filtros. */
    async search(plan: PropertySearchPlan): Promise<{ rows: PropertySearchRow[]; total: number }> {
      const { where, bind } = buildPropertyFilter(requireTenantId(), plan);
      const column = PROPERTY_SORT_COLUMNS[plan.sort];
      const direction = plan.order === "asc" ? "ASC" : "DESC";
      const total = await query<{ total: string }>(
        `SELECT count(*)::text AS total FROM "Property" p WHERE ${where}`,
        bind,
      );
      const rows = await query<PropertySearchRow>(
        `SELECT p."id", p."propertyTypeId", p."localityId", p."neighborhoodId", p."address",
                p."coveredM2", p."totalM2", p."bedrooms", p."bathrooms", p."updatedAt",
                (SELECT m."cloudinaryId" FROM "PropertyMedia" m
                  WHERE m."propertyId" = p."id" AND m."tenantId" = p."tenantId" AND m."type" = 'image'
                  ORDER BY m."position" LIMIT 1) AS "coverCloudinaryId"
         FROM "Property" p
         WHERE ${where}
         ORDER BY ${column} ${direction}, p."id"
         LIMIT ${String(plan.limit)} OFFSET ${String(plan.offset)}`,
        bind,
      );
      return { rows, total: Number(total[0]?.total ?? 0) };
    },
  };
}

export type PropertyRepository = ReturnType<typeof createPropertyRepository>;
