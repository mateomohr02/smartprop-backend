import {
  POST_TABLE_COLUMNS,
  type ListingLocale,
  type PostStatus,
  type TableFilters,
  type TableSort,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { createBinder, createTableSql, type SqlDictionary } from "../table-query.sql.js";

/**
 * Acceso SQL de las notas del blog en el PANEL: el listado (con busqueda por titulo) y la asignacion de slugs. SQL crudo
 * permitido solo aca. Todo corre en la transaccion del contexto (RLS filtra por tenant) y ademas lleva `tenantId = $1`
 * explicito, con el del contexto (nunca el del request). Nada del usuario se interpola: el texto y los filtros viajan
 * como parametros; lo unico que se compone son fragmentos fijos.
 */

export interface PostSearchPlan {
  q?: string | undefined;
  status?: PostStatus | undefined;
  locale?: ListingLocale | undefined;
  /** D40: orden (1 a 3 campos de `POST_TABLE_COLUMNS`). */
  sorts: readonly TableSort[];
  /** D40: filtros por columna ya validados; se combinan con AND con los parametros anteriores. */
  filters: TableFilters<typeof POST_TABLE_COLUMNS>;
  /** `Tenant.timezone`: corta los dias de las columnas de fecha. */
  timeZone: string;
  limit: number;
  offset: number;
}

export interface PostSearchRow {
  id: string;
  status: PostStatus;
  coverCloudinaryId: string | null;
  authorId: string | null;
  /** Titulo del idioma principal (o el primero que exista). */
  title: string | null;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Arma el WHERE y los parametros del listado (pura, probable sin base). `$1` es siempre el tenant. */
export function buildPostFilter(
  tenantId: string,
  plan: Pick<PostSearchPlan, "q" | "status" | "locale">,
): { where: string; bind: unknown[] } {
  const bind: unknown[] = [tenantId];
  const param = (value: unknown, cast: string): string => {
    bind.push(value);
    return `$${String(bind.length)}::${cast}`;
  };
  const conditions = [`p."tenantId" = $1::uuid`];
  if (plan.status) conditions.push(`p."status" = ${param(plan.status, "text")}`);
  if (plan.locale) {
    conditions.push(`EXISTS (
      SELECT 1 FROM "PostTranslation" t
      WHERE t."postId" = p."id" AND t."tenantId" = p."tenantId" AND t."locale" = ${param(plan.locale, "text")}
    )`);
  }
  if (plan.q) {
    const term = `catalog_norm(${param(plan.q, "text")})`;
    conditions.push(`EXISTS (
      SELECT 1 FROM "PostTranslation" t
      WHERE t."postId" = p."id" AND t."tenantId" = p."tenantId"
        AND strpos(catalog_norm(t."title"), ${term}) > 0
    )`);
  }
  return { where: conditions.join(" AND "), bind };
}

/** Titulo del idioma principal (o el primero que exista), como en el DTO del listado. */
const TITLE_SQL = `(SELECT t."title" FROM "PostTranslation" t
  WHERE t."postId" = p."id" AND t."tenantId" = p."tenantId"
  ORDER BY (t."locale" = 'es') DESC, t."locale" LIMIT 1)`;

/**
 * D40: diccionario campo -> SQL de la tabla del blog. `locale` filtra las notas que tienen traduccion en alguno de esos
 * idiomas (no se ordena). `author` filtra por UUID del autor dentro del tenant: un id ajeno no devuelve filas.
 */
export const POST_SQL_COLUMNS: SqlDictionary = {
  title: { expr: TITLE_SQL, sortExpr: `catalog_norm(${TITLE_SQL})` },
  status: { expr: `p."status"` },
  locale: {
    expr: `p."id"`,
    inSql: (values) => `EXISTS (
      SELECT 1 FROM "PostTranslation" tl
      WHERE tl."postId" = p."id" AND tl."tenantId" = p."tenantId" AND tl."locale" = ANY(${values})
    )`,
  },
  author: { expr: `p."authorId"` },
  publishedAt: { expr: `p."publishedAt"` },
  createdAt: { expr: `p."createdAt"` },
  updatedAt: { expr: `p."updatedAt"` },
};

export interface PostSearchSql {
  countSql: string;
  countBind: unknown[];
  rowsSql: string;
  rowsBind: unknown[];
}

/** Arma las dos consultas del listado (pura, probable sin base): filtros anteriores + filtros por columna + orden. */
export function buildPostSearch(tenantId: string, plan: PostSearchPlan): PostSearchSql {
  const base = buildPostFilter(tenantId, plan);
  const { bind, param } = createBinder(base.bind);
  const table = createTableSql({
    columns: POST_TABLE_COLUMNS,
    dictionary: POST_SQL_COLUMNS,
    param,
    bind,
    timeZone: plan.timeZone,
  });
  const conditions = table.filters(plan.filters);
  const countBind = bind.slice();
  const orderBy = table.order(plan.sorts, `p."id"`);
  const where = [base.where, ...conditions].join(" AND ");
  return {
    countSql: `SELECT count(*)::text AS total FROM "Post" p WHERE ${where}`,
    countBind,
    rowsSql: `SELECT p."id", p."status", p."coverCloudinaryId", p."authorId", p."publishedAt", p."createdAt", p."updatedAt",
                ${TITLE_SQL} AS "title"
         FROM "Post" p
         WHERE ${where}
         ORDER BY ${orderBy}
         LIMIT ${String(Math.trunc(plan.limit))} OFFSET ${String(Math.trunc(plan.offset))}`,
    rowsBind: bind,
  };
}

export function createPostRepository(sequelize: Sequelize) {
  const query = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  return {
    /** Una pagina del listado del panel y el total con los mismos filtros. */
    async search(plan: PostSearchPlan): Promise<{ rows: PostSearchRow[]; total: number }> {
      const built = buildPostSearch(requireTenantId(), plan);
      const total = await query<{ total: string }>(built.countSql, built.countBind);
      const rows = await query<PostSearchRow>(built.rowsSql, built.rowsBind);
      return { rows, total: Number(total[0]?.total ?? 0) };
    },

    /**
     * Fija `Post.updatedAt` con la hora del reloj inyectado. Sequelize trata `updatedAt` como solo lectura (la pisa con la hora
     * del proceso), asi que esta es la unica via para que el `lastModified` del sitemap salga del `Clock`.
     */
    async touchPost(postId: string, at: Date): Promise<void> {
      await query(
        `UPDATE "Post" SET "updatedAt" = $3::timestamptz WHERE "tenantId" = $1::uuid AND "id" = $2::uuid`,
        [requireTenantId(), postId, at],
      );
    },

    /**
     * Serializa la asignacion de slugs de un idioma dentro del tenant: dos altas simultaneas con el mismo titulo no
     * calculan el mismo slug. Es un lock de transaccion (se libera con el commit o el rollback).
     */
    async lockSlugSpace(locale: ListingLocale): Promise<void> {
      await query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [
        `post-slug:${requireTenantId()}:${locale}`,
      ]);
    },

    /** De los candidatos, los slugs que el tenant ya usa en ese idioma (sin contar la nota `excludePostId`). */
    async findTakenSlugs(
      locale: ListingLocale,
      candidates: readonly string[],
      excludePostId?: string,
    ): Promise<Set<string>> {
      const rows = await query<{ slug: string }>(
        `SELECT "slug" FROM "PostTranslation"
         WHERE "tenantId" = $1::uuid AND "locale" = $2::text AND "slug" = ANY($3::text[])
           AND ($4::uuid IS NULL OR "postId" <> $4::uuid)`,
        [requireTenantId(), locale, [...candidates], excludePostId ?? null],
      );
      return new Set(rows.map((row) => row.slug));
    },
  };
}

export type PostRepository = ReturnType<typeof createPostRepository>;
