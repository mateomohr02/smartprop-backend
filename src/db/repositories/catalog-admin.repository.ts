import type { NeighborhoodReviewStatus } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * Acceso SQL del backoffice de catalogo (M2-05, D9 ampliada, D20). SQL crudo permitido solo aca.
 *
 * TODO corre en la transaccion del contexto `superadmin` (`app.role = 'superadmin'`, tras el 2FA): la
 * politica `superadmin_all` de `Neighborhood` y `superadmin_all` de `Tenant` le permiten ver y escribir
 * todos los barrios (pendientes de cualquier tenant incluidos) y leer `Tenant`. Aca NO se reutiliza
 * `buildLocationSearchSql`: esa consulta es para el contexto de tenant (su visibilidad la decide RLS por
 * `createdByTenantId`); la de este repositorio filtra de forma EXPLICITA y devuelve, de otros tenants, solo
 * nombre e id (nunca quien creo el pendiente).
 *
 * Del `Tenant` creador se lee UNICAMENTE `slug` (D20: el superadmin nunca ve datos personales ni de
 * usuarios). Ninguna consulta interpola datos del request: todo viaja como parametro `$n`; lo unico que se
 * compone con texto son los identificadores del registro de referencias, validados por `assertIdentifier`.
 */

/** Barrio tal como lo ve el backoffice. */
export interface AdminNeighborhoodRow {
  id: string;
  name: string;
  slug: string;
  localityId: string;
  localityName: string;
  aliasOfId: string | null;
  reviewStatus: NeighborhoodReviewStatus;
  /** Solo los pendientes lo tienen. Nunca se devuelve en una respuesta HTTP. */
  createdByTenantId: string | null;
}

export interface ReviewRow extends AdminNeighborhoodRow {
  createdAt: Date;
  /** Slug del tenant creador: el unico dato suyo que ve el backoffice. */
  tenantSlug: string;
  /** Camino de la localidad hacia arriba: [localidad, departamento, provincia, pais]. */
  localityPath: string[];
}

export interface SimilarRow {
  id: string;
  name: string;
  /** Camino del barrio parecido (el propio elemento primero). */
  path: string[];
  reviewStatus: NeighborhoodReviewStatus;
  matchedAlias: string | null;
  score: number;
}

export interface SimilarPlan {
  localityId: string;
  /** Nombre del barrio revisado; la base lo normaliza con `catalog_norm`. */
  name: string;
  excludeId: string;
  limit: number;
  similarityThreshold: number;
  wordSimilarityThreshold: number;
}

export interface ReviewListPlan {
  status: NeighborhoodReviewStatus;
  limit: number;
  offset: number;
}

/** Una referencia a `Neighborhood` registrada por otro modulo (ver `CatalogReferenceRegistry`). */
export interface ReferenceTarget {
  table: string;
  column: string;
}

export interface CatalogAdminRepository {
  /** Pendientes (o aprobados con creador) mas viejos primero, paginados, con el slug del tenant creador. */
  listReviews(plan: ReviewListPlan): Promise<{ rows: ReviewRow[]; total: number }>;
  /** Barrios parecidos en la misma localidad: aprobados, alias y pendientes de CUALQUIER tenant (sin su creador). */
  findSimilar(plan: SimilarPlan): Promise<SimilarRow[]>;
  /** Localidad del barrio, sin bloquear. `null` si no existe. */
  findLocalityIdOf(id: string): Promise<string | null>;
  /** Serializa las escrituras de catalogo de una localidad hasta el fin de la transaccion. */
  lockLocality(localityId: string): Promise<void>;
  /** Barrio con `FOR UPDATE`. */
  findForUpdate(id: string): Promise<AdminNeighborhoodRow | null>;
  findById(id: string): Promise<AdminNeighborhoodRow | null>;
  /** Id de un barrio aprobado (o alias aprobado) con ese nombre normalizado en la localidad, distinto de `excludeId`. */
  findApprovedByName(localityId: string, name: string, excludeId: string): Promise<string | null>;
  /** Id de otro pendiente del mismo creador con ese nombre normalizado en la localidad. */
  findCreatorPendingByName(
    localityId: string,
    name: string,
    creatorTenantId: string,
    excludeId: string,
  ): Promise<string | null>;
  /** Slugs (`base`, `base-2`...) que chocan entre los aprobados de la localidad. */
  takenApprovedSlugs(localityId: string, base: string): Promise<string[]>;
  /** Slugs que chocan entre los aprobados y los pendientes del mismo creador, sin contar `excludeId`. */
  takenSlugsForCreator(
    localityId: string,
    base: string,
    creatorTenantId: string,
    excludeId: string,
  ): Promise<string[]>;
  /** Aprueba: `approved`, `createdByTenantId = NULL` y el slug dado. `null` si ya no estaba pendiente. */
  markApproved(id: string, slug: string, now: Date): Promise<AdminNeighborhoodRow | null>;
  /** Cambia el nombre y el slug de un pendiente (sigue `pending_review`). `null` si ya no estaba pendiente. */
  renamePending(
    id: string,
    name: string,
    slug: string,
    now: Date,
  ): Promise<AdminNeighborhoodRow | null>;
  /** Deja el pendiente como alias aprobado del destino (`createdByTenantId = NULL`). `null` si ya no estaba pendiente. */
  markAlias(id: string, targetId: string, now: Date): Promise<AdminNeighborhoodRow | null>;
  /** Reasigna `column` de `table` del origen al destino. Devuelve las filas movidas. */
  reassignReference(
    reference: ReferenceTarget,
    sourceId: string,
    targetId: string,
  ): Promise<number>;
}

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,62}$/;

/** Los identificadores de tabla/columna los registra el codigo (nunca un request); aun asi se validan antes de interpolarlos. */
export function assertIdentifier(value: string, what: string): string {
  if (!IDENTIFIER.test(value)) {
    throw new Error(`${what} invalido para el registro de referencias: ${value}`);
  }
  return value;
}

const NEIGHBORHOOD_COLUMNS = `n.id, n.name, n.slug, n."localityId", l.name AS "localityName",
  n."aliasOfId", n."reviewStatus", n."createdByTenantId"`;

const LOCALITY_CHAIN = `JOIN "Locality" l ON l.id = n."localityId"
  JOIN "Department" d ON d.id = l."departmentId"
  JOIN "Province" p ON p.id = d."provinceId"
  JOIN "Country" c ON c.id = p."countryId"`;

export function createCatalogAdminRepository(sequelize: Sequelize): CatalogAdminRepository {
  const select = async <T extends object>(sql: string, bind: unknown[] = []): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  const one = async (id: string): Promise<AdminNeighborhoodRow | null> =>
    (
      await select<AdminNeighborhoodRow>(
        `SELECT ${NEIGHBORHOOD_COLUMNS} FROM "Neighborhood" n
         JOIN "Locality" l ON l.id = n."localityId" WHERE n.id = $1::uuid`,
        [id],
      )
    )[0] ?? null;

  /** UPDATE ... RETURNING id y luego la fila completa (con el nombre de la localidad). */
  const updated = async (sql: string, bind: unknown[]): Promise<AdminNeighborhoodRow | null> => {
    const rows = await select<{ id: string }>(sql, bind);
    const id = rows[0]?.id;
    return id ? one(id) : null;
  };

  return {
    async listReviews({ status, limit, offset }) {
      // `createdByTenantId IS NOT NULL`: la bandeja muestra quien propuso cada barrio. Un barrio aprobado
      // (o un alias) ya no tiene creador (es dato interno del pendiente), asi que `approved` queda vacia.
      const rows = await select<
        AdminNeighborhoodRow & { createdAt: Date; tenantSlug: string; localityPath: string[] }
      >(
        `SELECT ${NEIGHBORHOOD_COLUMNS}, n."createdAt", t.slug AS "tenantSlug",
                ARRAY[l.name, d.name, p.name, c.name] AS "localityPath"
         FROM "Neighborhood" n ${LOCALITY_CHAIN}
         JOIN "Tenant" t ON t.id = n."createdByTenantId"
         WHERE n."reviewStatus" = $1::text AND n."createdByTenantId" IS NOT NULL
         ORDER BY n."createdAt" ASC, n.id ASC
         LIMIT $2::int OFFSET $3::int`,
        [status, limit, offset],
      );
      const total = await select<{ total: string }>(
        `SELECT count(*) AS total FROM "Neighborhood" n
         WHERE n."reviewStatus" = $1::text AND n."createdByTenantId" IS NOT NULL`,
        [status],
      );
      return { rows, total: Number(total[0]?.total ?? 0) };
    },

    async findSimilar(plan) {
      await sequelize.query(
        `SELECT set_config('pg_trgm.similarity_threshold', $1, true),
                set_config('pg_trgm.word_similarity_threshold', $2, true)`,
        {
          bind: [String(plan.similarityThreshold), String(plan.wordSimilarityThreshold)],
          type: QueryTypes.SELECT,
          transaction: requireContext().transaction,
        },
      );
      // `m` es la fila que coincide por nombre (puede ser un alias); `t` el barrio final al que apunta. NO
      // hay filtro por creador: el superadmin ve los pendientes de todos, pero esta consulta devuelve solo
      // id, nombre, camino y estado del parecido, jamas el tenant que lo creo.
      const rows = await select<SimilarRow>(
        `SELECT id, name, path, "reviewStatus", "matchedAlias", score
         FROM (
           SELECT DISTINCT ON (id) *
           FROM (
             SELECT t.id, t.name, ARRAY[t.name, l.name, d.name, p.name, c.name] AS path,
                    t."reviewStatus", CASE WHEN m."aliasOfId" IS NOT NULL THEN m.name END AS "matchedAlias",
                    GREATEST(similarity(m."nameNorm", catalog_norm($1::text)),
                             word_similarity(catalog_norm($1::text), m."nameNorm")) AS score
             FROM "Neighborhood" m
             JOIN "Neighborhood" t ON t.id = COALESCE(m."aliasOfId", m.id)
             JOIN "Locality" l ON l.id = t."localityId"
             JOIN "Department" d ON d.id = l."departmentId"
             JOIN "Province" p ON p.id = d."provinceId"
             JOIN "Country" c ON c.id = p."countryId"
             WHERE m."localityId" = $2::uuid AND m.id <> $3::uuid AND t.id <> $3::uuid
               AND (m."nameNorm" % catalog_norm($1::text) OR catalog_norm($1::text) <% m."nameNorm")
           ) found
           ORDER BY id, score DESC, "matchedAlias" NULLS FIRST
         ) best
         ORDER BY score DESC, name ASC, id ASC
         LIMIT $4::int`,
        [plan.name, plan.localityId, plan.excludeId, plan.limit],
      );
      return rows.map((row) => ({ ...row, score: Number(row.score) }));
    },

    async findLocalityIdOf(id) {
      const rows = await select<{ localityId: string }>(
        `SELECT "localityId" FROM "Neighborhood" WHERE id = $1::uuid`,
        [id],
      );
      return rows[0]?.localityId ?? null;
    },

    async lockLocality(localityId) {
      await select(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [
        `catalog:neighborhood:${localityId}`,
      ]);
    },

    async findForUpdate(id) {
      return (
        (
          await select<AdminNeighborhoodRow>(
            `SELECT ${NEIGHBORHOOD_COLUMNS} FROM "Neighborhood" n
             JOIN "Locality" l ON l.id = n."localityId" WHERE n.id = $1::uuid FOR UPDATE OF n`,
            [id],
          )
        )[0] ?? null
      );
    },

    findById: one,

    async findApprovedByName(localityId, name, excludeId) {
      const rows = await select<{ id: string }>(
        `SELECT id FROM "Neighborhood"
         WHERE "localityId" = $1::uuid AND "reviewStatus" = 'approved'
           AND "nameNorm" = catalog_norm($2::text) AND id <> $3::uuid
         LIMIT 1`,
        [localityId, name, excludeId],
      );
      return rows[0]?.id ?? null;
    },

    async findCreatorPendingByName(localityId, name, creatorTenantId, excludeId) {
      const rows = await select<{ id: string }>(
        `SELECT id FROM "Neighborhood"
         WHERE "localityId" = $1::uuid AND "reviewStatus" = 'pending_review'
           AND "createdByTenantId" = $3::uuid AND "nameNorm" = catalog_norm($2::text)
           AND id <> $4::uuid
         LIMIT 1`,
        [localityId, name, creatorTenantId, excludeId],
      );
      return rows[0]?.id ?? null;
    },

    async takenApprovedSlugs(localityId, base) {
      const rows = await select<{ slug: string }>(
        `SELECT slug FROM "Neighborhood"
         WHERE "localityId" = $1::uuid AND "reviewStatus" = 'approved'
           AND (slug = $2::text OR slug LIKE $2::text || '-%')`,
        [localityId, base],
      );
      return rows.map((row) => row.slug);
    },

    async takenSlugsForCreator(localityId, base, creatorTenantId, excludeId) {
      const rows = await select<{ slug: string }>(
        `SELECT slug FROM "Neighborhood"
         WHERE "localityId" = $1::uuid AND id <> $4::uuid
           AND ("reviewStatus" = 'approved'
                OR ("reviewStatus" = 'pending_review' AND "createdByTenantId" = $3::uuid))
           AND (slug = $2::text OR slug LIKE $2::text || '-%')`,
        [localityId, base, creatorTenantId, excludeId],
      );
      return rows.map((row) => row.slug);
    },

    markApproved(id, slug, now) {
      // `createdByTenantId = NULL` es obligatorio: un aprobado lo ve todo el mundo y el id del tenant que
      // lo propuso no debe poder leerse (CHECK `Neighborhood_pending_creator_check` lo permite).
      return updated(
        `UPDATE "Neighborhood"
         SET "reviewStatus" = 'approved', "createdByTenantId" = NULL, slug = $2::text, "updatedAt" = $3::timestamptz
         WHERE id = $1::uuid AND "reviewStatus" = 'pending_review' AND "aliasOfId" IS NULL
         RETURNING id`,
        [id, slug, now],
      );
    },

    renamePending(id, name, slug, now) {
      return updated(
        `UPDATE "Neighborhood"
         SET name = $2::text, slug = $3::text, "updatedAt" = $4::timestamptz
         WHERE id = $1::uuid AND "reviewStatus" = 'pending_review' AND "aliasOfId" IS NULL
         RETURNING id`,
        [id, name, slug, now],
      );
    },

    markAlias(id, targetId, now) {
      return updated(
        `UPDATE "Neighborhood"
         SET "aliasOfId" = $2::uuid, "reviewStatus" = 'approved', "createdByTenantId" = NULL,
             "updatedAt" = $3::timestamptz
         WHERE id = $1::uuid AND "reviewStatus" = 'pending_review' AND "aliasOfId" IS NULL
         RETURNING id`,
        [id, targetId, now],
      );
    },

    async reassignReference({ table, column }, sourceId, targetId) {
      const t = assertIdentifier(table, "tabla");
      const c = assertIdentifier(column, "columna");
      const rows = await select<{ moved: number }>(
        `WITH moved AS (
           UPDATE "${t}" SET "${c}" = $2::uuid WHERE "${c}" = $1::uuid RETURNING 1
         ) SELECT count(*)::int AS moved FROM moved`,
        [sourceId, targetId],
      );
      return Number(rows[0]?.moved ?? 0);
    },
  };
}
