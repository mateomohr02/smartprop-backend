import {
  LOCATION_KINDS,
  type LocationKind,
  type NeighborhoodReviewStatus,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * Acceso SQL al catalogo global (D9): busqueda de ubicaciones, alta de barrios y catalogos planos. SQL crudo
 * permitido solo aca. TODO corre dentro de la transaccion del contexto (`requireContext().transaction`),
 * asi que lo que cada consulta ve lo decide RLS (migracion 013): los barrios `approved` y, ademas, los
 * `pending_review` del tenant creador (el superadmin ve todos). Ninguna consulta interpola datos del
 * usuario: el termino y los filtros viajan como parametros (`$n`); lo unico que se compone con texto son
 * fragmentos fijos elegidos por tipo.
 */

export interface LocationSearchPlan {
  /** Texto ya validado (`LocationSearchQuerySchema`); la base lo normaliza con `catalog_norm`. */
  term: string;
  limit: number;
  kinds?: readonly LocationKind[];
  countryCode?: string;
  provinceId?: string;
  /** Solo para el tipo `neighborhood`: barrios de una localidad. Exige `kinds: ["neighborhood"]`. */
  localityId?: string;
  /** Ids (ya resueltos al destino de un alias) que no deben aparecer. */
  excludeIds?: readonly string[];
  /** `pg_trgm.similarity_threshold`: umbral del operador `%` (tolerancia a tipeos). */
  similarityThreshold: number;
  /** `pg_trgm.word_similarity_threshold`: umbral de `<%` (el termino coincide con una parte del nombre). */
  wordSimilarityThreshold: number;
}

export interface LocationRow {
  kind: LocationKind;
  id: string;
  name: string;
  path: string[];
  reviewStatus: NeighborhoodReviewStatus;
  matchedAlias: string | null;
  score: number;
}

export interface NeighborhoodRow {
  id: string;
  name: string;
  slug: string;
  localityId: string;
  localityName: string;
  reviewStatus: NeighborhoodReviewStatus;
  createdByTenantId: string | null;
}

export interface FlatCatalogRow {
  id: string;
  name: string;
  slug: string;
}

export type FlatCatalog = "PropertyType" | "Amenity" | "RoomType";
/** Nombres fijos de tabla (nunca un dato del request): permite componer el SELECT sin interpolar input. */
const FLAT_CATALOG_TABLES: Record<FlatCatalog, string> = {
  PropertyType: '"PropertyType"',
  Amenity: '"Amenity"',
  RoomType: '"RoomType"',
};

/** Termino normalizado en la base (acentos, mayusculas, espacios): igual que `Locality.nameNorm`. */
const TERM = "catalog_norm($1::text)";
const matches = (column: string): string => `(${column} % ${TERM} OR ${TERM} <% ${column})`;
const scoreOf = (column: string): string =>
  `GREATEST(similarity(${column}, ${TERM}), word_similarity(${TERM}, ${column}))`;

/** Orden de los tipos ante igual similitud: lo mas general primero. */
const KIND_RANK: Record<LocationKind, number> = {
  country: 0,
  province: 1,
  department: 2,
  locality: 3,
  neighborhood: 4,
};

/**
 * Arma la consulta de busqueda (pura, probable sin base). `$1` termino, `$2` limite y despues los filtros
 * que apliquen, siempre como parametros. Un barrio fusionado se encuentra por su nombre viejo: la fila
 * coincidente es el alias y el resultado es su destino (`matchedAlias`); si coinciden alias y destino, gana
 * la de mayor similitud (a igualdad, el nombre actual).
 */
export function buildLocationSearchSql(plan: LocationSearchPlan): { sql: string; bind: unknown[] } {
  const kinds = plan.kinds && plan.kinds.length > 0 ? plan.kinds : LOCATION_KINDS;
  if (plan.localityId && !(kinds.length === 1 && kinds[0] === "neighborhood")) {
    throw new Error("localityId solo aplica a la busqueda de barrios");
  }
  const bind: unknown[] = [plan.term, plan.limit];
  const param = (value: unknown, cast: string): string => {
    bind.push(value);
    return `$${String(bind.length)}::${cast}`;
  };
  const countryParam = plan.countryCode ? param(plan.countryCode, "text") : undefined;
  const provinceParam = plan.provinceId ? param(plan.provinceId, "uuid") : undefined;
  const localityParam = plan.localityId ? param(plan.localityId, "uuid") : undefined;
  const excludeParam =
    plan.excludeIds && plan.excludeIds.length > 0
      ? param([...plan.excludeIds], "uuid[]")
      : undefined;

  const where = (...conditions: (string | undefined)[]): string =>
    conditions.filter((c): c is string => c !== undefined).join(" AND ");
  const select = (kind: LocationKind, body: string): string => `
    SELECT '${kind}'::text AS kind, ${body.trim()}`;

  const branches: string[] = [];
  for (const kind of kinds) {
    // Con un filtro de provincia no hay pais que buscar; con uno de localidad solo barrios (validado arriba).
    switch (kind) {
      case "country":
        if (provinceParam) break;
        branches.push(
          select(
            "country",
            `c.id, c.name, ARRAY[c.name] AS path, 'approved'::text AS "reviewStatus",
             NULL::text AS "matchedAlias", ${scoreOf("catalog_norm(c.name)")} AS score, ${KIND_RANK.country} AS rank
             FROM "Country" c
             WHERE ${where(matches("catalog_norm(c.name)"), countryParam && `c.code = ${countryParam}`)}`,
          ),
        );
        break;
      case "province":
        branches.push(
          select(
            "province",
            `p.id, p.name, ARRAY[p.name, c.name] AS path, 'approved'::text AS "reviewStatus",
             NULL::text AS "matchedAlias", ${scoreOf('p."nameNorm"')} AS score, ${KIND_RANK.province} AS rank
             FROM "Province" p JOIN "Country" c ON c.id = p."countryId"
             WHERE ${where(matches('p."nameNorm"'), countryParam && `c.code = ${countryParam}`, provinceParam && `p.id = ${provinceParam}`)}`,
          ),
        );
        break;
      case "department":
        branches.push(
          select(
            "department",
            `d.id, d.name, ARRAY[d.name, p.name, c.name] AS path, 'approved'::text AS "reviewStatus",
             NULL::text AS "matchedAlias", ${scoreOf('d."nameNorm"')} AS score, ${KIND_RANK.department} AS rank
             FROM "Department" d JOIN "Province" p ON p.id = d."provinceId"
             JOIN "Country" c ON c.id = p."countryId"
             WHERE ${where(matches('d."nameNorm"'), countryParam && `c.code = ${countryParam}`, provinceParam && `p.id = ${provinceParam}`)}`,
          ),
        );
        break;
      case "locality":
        branches.push(
          select(
            "locality",
            `l.id, l.name, ARRAY[l.name, d.name, p.name, c.name] AS path, 'approved'::text AS "reviewStatus",
             NULL::text AS "matchedAlias", ${scoreOf('l."nameNorm"')} AS score, ${KIND_RANK.locality} AS rank
             FROM "Locality" l JOIN "Department" d ON d.id = l."departmentId"
             JOIN "Province" p ON p.id = d."provinceId" JOIN "Country" c ON c.id = p."countryId"
             WHERE ${where(matches('l."nameNorm"'), countryParam && `c.code = ${countryParam}`, provinceParam && `p.id = ${provinceParam}`)}`,
          ),
        );
        break;
      case "neighborhood":
        // `n` es la fila que coincide por nombre (puede ser un alias); `t` el barrio final al que apunta.
        branches.push(
          select(
            "neighborhood",
            `t.id, t.name, ARRAY[t.name, l.name, d.name, p.name, c.name] AS path, t."reviewStatus",
             CASE WHEN n."aliasOfId" IS NOT NULL THEN n.name END AS "matchedAlias",
             ${scoreOf('n."nameNorm"')} AS score, ${KIND_RANK.neighborhood} AS rank
             FROM "Neighborhood" n
             JOIN "Neighborhood" t ON t.id = COALESCE(n."aliasOfId", n.id)
             JOIN "Locality" l ON l.id = t."localityId"
             JOIN "Department" d ON d.id = l."departmentId"
             JOIN "Province" p ON p.id = d."provinceId" JOIN "Country" c ON c.id = p."countryId"
             WHERE ${where(matches('n."nameNorm"'), countryParam && `c.code = ${countryParam}`, provinceParam && `p.id = ${provinceParam}`, localityParam && `l.id = ${localityParam}`)}`,
          ),
        );
        break;
    }
  }
  if (branches.length === 0) {
    // Combinacion de filtros sin ningun tipo aplicable (p. ej. `kind=country` con `provinceId`).
    return { sql: "", bind };
  }

  const sql = `
    SELECT kind, id, name, path, "reviewStatus", "matchedAlias", score
    FROM (
      SELECT DISTINCT ON (kind, id) *
      FROM (${branches.join("\n    UNION ALL\n")}) found
      ${excludeParam ? `WHERE id <> ALL(${excludeParam})` : ""}
      ORDER BY kind, id, score DESC, "matchedAlias" NULLS FIRST
    ) best
    ORDER BY score DESC, rank ASC, name ASC, id ASC
    LIMIT $2::int`;
  return { sql, bind };
}

export interface CatalogRepository {
  searchLocations(plan: LocationSearchPlan): Promise<LocationRow[]>;
  findLocality(id: string): Promise<{ id: string; name: string } | null>;
  /** Barrio (o el destino de su alias) con ese nombre en la localidad, entre los aprobados y los pendientes PROPIOS. */
  findVisibleNeighborhoodByName(localityId: string, name: string): Promise<NeighborhoodRow | null>;
  /** Pendientes de revision del tenant del contexto. */
  countOwnPending(): Promise<number>;
  /** Slugs de la localidad que chocan con `base` (`base`, `base-2`...), entre los aprobados y los pendientes propios. */
  takenSlugs(localityId: string, base: string): Promise<string[]>;
  /** Inserta como `pending_review` del tenant del contexto. `null` si una carrera ya lo creo. */
  insertPendingNeighborhood(input: {
    localityId: string;
    name: string;
    slug: string;
  }): Promise<NeighborhoodRow | null>;
  listFlat(catalog: FlatCatalog): Promise<FlatCatalogRow[]>;
}

/** Fija los umbrales de `pg_trgm` para esta transaccion (`set_config(..., true)` = SET LOCAL). */
async function setThresholds(
  sequelize: Sequelize,
  plan: LocationSearchPlan,
  transaction: ReturnType<typeof requireContext>["transaction"],
): Promise<void> {
  await sequelize.query(
    `SELECT set_config('pg_trgm.similarity_threshold', $1, true),
            set_config('pg_trgm.word_similarity_threshold', $2, true)`,
    {
      bind: [String(plan.similarityThreshold), String(plan.wordSimilarityThreshold)],
      type: QueryTypes.SELECT,
      transaction,
    },
  );
}

const NEIGHBORHOOD_COLUMNS = `t.id, t.name, t.slug, t."localityId", l.name AS "localityName",
  t."reviewStatus", t."createdByTenantId"`;

export function createCatalogRepository(sequelize: Sequelize): CatalogRepository {
  const select = async <T extends object>(sql: string, bind: unknown[] = []): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  return {
    async searchLocations(plan) {
      const { sql, bind } = buildLocationSearchSql(plan);
      if (sql === "") return [];
      await setThresholds(sequelize, plan, requireContext().transaction);
      const rows = await select<LocationRow>(sql, bind);
      return rows.map((row) => ({ ...row, score: Number(row.score) }));
    },

    async findLocality(id) {
      const rows = await select<{ id: string; name: string }>(
        `SELECT id, name FROM "Locality" WHERE id = $1::uuid`,
        [id],
      );
      return rows[0] ?? null;
    },

    async findVisibleNeighborhoodByName(localityId, name) {
      const tenantId = requireContext().tenantId;
      const rows = await select<NeighborhoodRow>(
        `SELECT ${NEIGHBORHOOD_COLUMNS}
         FROM "Neighborhood" n
         JOIN "Neighborhood" t ON t.id = COALESCE(n."aliasOfId", n.id)
         JOIN "Locality" l ON l.id = t."localityId"
         WHERE n."localityId" = $1::uuid AND n."nameNorm" = catalog_norm($2::text)
           AND (n."reviewStatus" = 'approved' OR n."createdByTenantId" = $3::uuid)
         ORDER BY (n."reviewStatus" = 'approved') DESC, (n."aliasOfId" IS NULL) DESC, n.id
         LIMIT 1`,
        [localityId, name, tenantId],
      );
      return rows[0] ?? null;
    },

    async countOwnPending() {
      const rows = await select<{ total: string }>(
        `SELECT count(*) AS total FROM "Neighborhood"
         WHERE "reviewStatus" = 'pending_review' AND "createdByTenantId" = $1::uuid`,
        [requireContext().tenantId],
      );
      return Number(rows[0]?.total ?? 0);
    },

    async takenSlugs(localityId, base) {
      const rows = await select<{ slug: string }>(
        `SELECT slug FROM "Neighborhood"
         WHERE "localityId" = $1::uuid
           AND ("reviewStatus" = 'approved' OR "createdByTenantId" = $2::uuid)
           AND (slug = $3::text OR slug LIKE $3::text || '-%')`,
        [localityId, requireContext().tenantId, base],
      );
      return rows.map((row) => row.slug);
    },

    async insertPendingNeighborhood({ localityId, name, slug }) {
      // `createdByTenantId` sale del contexto, nunca de un argumento. `ON CONFLICT DO NOTHING` (sin
      // objetivo) cubre los dos unicos parciales de pendientes sin abortar la transaccion.
      const rows = await select<{ id: string }>(
        `INSERT INTO "Neighborhood" ("localityId", "slug", "name", "reviewStatus", "createdByTenantId")
         VALUES ($1::uuid, $2::text, $3::text, 'pending_review', $4::uuid)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [localityId, slug, name, requireContext().tenantId],
      );
      const id = rows[0]?.id;
      if (!id) return null;
      const created = await select<NeighborhoodRow>(
        `SELECT ${NEIGHBORHOOD_COLUMNS}
         FROM "Neighborhood" t JOIN "Locality" l ON l.id = t."localityId" WHERE t.id = $1::uuid`,
        [id],
      );
      return created[0] ?? null;
    },

    async listFlat(catalog) {
      return select<FlatCatalogRow>(
        `SELECT id, name, slug FROM ${FLAT_CATALOG_TABLES[catalog]} ORDER BY catalog_norm(name), id`,
      );
    },
  };
}
