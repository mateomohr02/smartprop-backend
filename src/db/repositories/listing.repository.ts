import {
  LISTING_TABLE_COLUMNS,
  type ListingClosedReason,
  type ListingLocale,
  type ListingOperation,
  type ListingStatus,
  type PriceCurrency,
  type TableFilters,
  type TableSort,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import {
  listingViewsSubquery,
  withSummarySource,
  type OpenWindow,
} from "./metric-aggregate.sql.js";
import {
  createBinder,
  createTableSql,
  lazy,
  type ParamFn,
  type SqlDictionary,
} from "../table-query.sql.js";

/**
 * Acceso SQL de las publicaciones: el listado del panel (con joins) y la asignacion de slugs. SQL crudo
 * permitido solo aca. Todo corre en la transaccion del contexto (RLS filtra por tenant) y ademas lleva
 * `tenantId = $1` explicito, con el del contexto (nunca el del request). Nada del usuario se interpola:
 * el texto y los filtros viajan como parametros; lo unico que se compone son fragmentos fijos.
 */

export interface ListingSearchPlan {
  q?: string | undefined;
  status?: ListingStatus | undefined;
  operation?: ListingOperation | undefined;
  propertyTypeId?: string | undefined;
  localityId?: string | undefined;
  agentId?: string | undefined;
  /** D40: orden (1 a 3 campos de `LISTING_TABLE_COLUMNS`). */
  sorts: readonly TableSort[];
  /** D40: filtros por columna ya validados. */
  filters: TableFilters<typeof LISTING_TABLE_COLUMNS>;
  /** `Tenant.timezone`: corta los dias de las columnas de fecha y de `daysOnMarket`. */
  timeZone: string;
  /** "Ahora" del reloj inyectado (para `daysOnMarket` en SQL). */
  now: Date;
  /** Ventana de `visits30d` (dias de `timeZone`) y dias abiertos que se agregan en vivo. */
  visits: { from: string; to: string; open: readonly OpenWindow[] };
  limit: number;
  offset: number;
}

export interface ListingSearchRow {
  id: string;
  propertyId: string;
  operation: ListingOperation;
  status: ListingStatus;
  closedReason: ListingClosedReason | null;
  title: string | null;
  priceAmount: number | null;
  priceCurrency: PriceCurrency;
  priceVisible: boolean;
  isFeatured: boolean;
  agentId: string | null;
  agentName: string | null;
  coverCloudinaryId: string | null;
  localityId: string | null;
  localityName: string | null;
  publishedAt: Date | null;
  closedAt: Date | null;
  updatedAt: Date;
}

interface RawListingRow extends Omit<ListingSearchRow, "priceAmount"> {
  priceAmount: string | null;
}

const FROM = `
  FROM "Listing" l
  JOIN "Property" p ON p."id" = l."propertyId" AND p."tenantId" = l."tenantId"
  LEFT JOIN "User" u ON u."id" = l."agentId" AND u."tenantId" = l."tenantId"
  LEFT JOIN "Locality" loc ON loc."id" = p."localityId"`;

/** Arma el WHERE y los parametros del listado (pura, probable sin base). `$1` es siempre el tenant. */
export function buildListingFilter(
  tenantId: string,
  plan: ListingSearchPlan,
): { where: string; bind: unknown[] } {
  const bind: unknown[] = [tenantId];
  const param = (value: unknown, cast: string): string => {
    bind.push(value);
    return `$${String(bind.length)}::${cast}`;
  };
  const conditions = [`l."tenantId" = $1::uuid`];
  if (plan.status) conditions.push(`l."status" = ${param(plan.status, "text")}`);
  if (plan.operation) conditions.push(`l."operation" = ${param(plan.operation, "text")}`);
  if (plan.propertyTypeId) {
    conditions.push(`p."propertyTypeId" = ${param(plan.propertyTypeId, "uuid")}`);
  }
  if (plan.localityId) conditions.push(`p."localityId" = ${param(plan.localityId, "uuid")}`);
  if (plan.agentId) conditions.push(`l."agentId" = ${param(plan.agentId, "uuid")}`);
  if (plan.q) {
    const term = `catalog_norm(${param(plan.q, "text")})`;
    conditions.push(`(
      strpos(p."addressNorm", ${term}) > 0
      OR EXISTS (
        SELECT 1 FROM "ListingTranslation" t
        WHERE t."listingId" = l."id" AND t."tenantId" = l."tenantId"
          AND strpos(catalog_norm(t."title"), ${term}) > 0
      )
    )`);
  }
  return { where: conditions.join(" AND "), bind };
}

/** Titulo de la publicacion: el del idioma por defecto si existe, si no el primero. */
const TITLE_SQL = `(SELECT t."title" FROM "ListingTranslation" t
  WHERE t."listingId" = l."id" AND t."tenantId" = l."tenantId"
  ORDER BY (t."locale" = 'es') DESC, t."locale" LIMIT 1)`;

/**
 * D40: diccionario campo -> SQL de la tabla de publicaciones (P2). UNICA fuente de las columnas que se pueden ordenar
 * y filtrar; el campo que pide el cliente solo se usa para buscar aca. Los agregados (`leadCount`, `visits30d`) son
 * uniones con una subconsulta agrupada que se agregan SOLO si la columna se usa, asi ordenar y filtrar valen sobre
 * TODO el conjunto y no solo la pagina. `daysOnMarket` replica `listing.days.ts` (dias de calendario en la zona del
 * tenant). Los parametros de una expresion se registran solo si la columna se usa (un parametro sin usar rompe la consulta).
 */
export function listingDictionary(
  plan: Pick<ListingSearchPlan, "timeZone" | "now" | "visits">,
  param: ParamFn,
): SqlDictionary {
  const zone = lazy(() => param(plan.timeZone, "text"));
  const now = lazy(() => param(plan.now, "timestamptz"));
  const days = lazy(
    () => `(CASE WHEN l."publishedAt" IS NULL THEN NULL ELSE
      GREATEST(0, ((COALESCE(l."closedAt", ${now()}) AT TIME ZONE ${zone()})::date
                   - (l."publishedAt" AT TIME ZONE ${zone()})::date)) END)`,
  );
  return {
    title: { expr: TITLE_SQL, sortExpr: `catalog_norm(${TITLE_SQL})` },
    operation: { expr: `l."operation"` },
    status: { expr: `l."status"` },
    price: { expr: `l."priceAmount"` },
    currency: { expr: `l."priceCurrency"` },
    isFeatured: { expr: `l."isFeatured"` },
    agent: { expr: `l."agentId"` },
    locality: { expr: `p."localityId"` },
    daysOnMarket: {
      get expr() {
        return days();
      },
    },
    leadCount: {
      expr: `COALESCE(lc."n", 0)`,
      join: {
        key: "leads",
        sql: () => `LEFT JOIN (SELECT "listingId", count(*) AS "n" FROM "Lead"
          WHERE "tenantId" = $1::uuid AND "listingId" IS NOT NULL GROUP BY "listingId") lc
          ON lc."listingId" = l."id"`,
      },
    },
    visits30d: {
      expr: `COALESCE(vw."n", 0)`,
      join: {
        key: "views",
        sql: (p, bind) =>
          `LEFT JOIN ${listingViewsSubquery(plan.visits.open, bind, {
            tenant: "$1",
            from: p(plan.visits.from, "date"),
            to: p(plan.visits.to, "date"),
          })} vw ON vw."listingId" = l."id"`,
      },
    },
    publishedAt: { expr: `l."publishedAt"` },
    createdAt: { expr: `l."createdAt"` },
    updatedAt: { expr: `l."updatedAt"` },
  };
}

export interface ListingSearchSql {
  countSql: string;
  countBind: unknown[];
  rowsSql: string;
  rowsBind: unknown[];
}

/**
 * Arma las dos consultas del listado (pura, probable sin base). El conteo lleva SOLO lo que los filtros necesitan
 * (sus parametros son el prefijo de los de la pagina, sin ninguno sin usar); la pagina suma las uniones del orden.
 */
export function buildListingSearch(tenantId: string, plan: ListingSearchPlan): ListingSearchSql {
  const base = buildListingFilter(tenantId, plan);
  const { bind, param } = createBinder(base.bind);
  const table = createTableSql({
    columns: LISTING_TABLE_COLUMNS,
    dictionary: listingDictionary(plan, param),
    param,
    bind,
    timeZone: plan.timeZone,
  });
  const conditions = table.filters(plan.filters);
  const filterJoins = table.joins().join("\n");
  const countBind = bind.slice();
  const orderBy = table.order(plan.sorts, `l."id"`);
  const allJoins = table.joins().join("\n");
  const where = [base.where, ...conditions].join(" AND ");
  return {
    countSql: `SELECT count(*)::text AS total ${FROM} ${filterJoins} WHERE ${where}`,
    countBind,
    rowsSql: `SELECT l."id", l."propertyId", l."operation", l."status", l."closedReason", l."priceAmount",
                l."priceCurrency", l."priceVisible", l."isFeatured", l."agentId", u."name" AS "agentName",
                l."publishedAt", l."closedAt", l."updatedAt", p."localityId", loc."name" AS "localityName",
                ${TITLE_SQL} AS "title",
                (SELECT m."cloudinaryId" FROM "PropertyMedia" m
                  WHERE m."propertyId" = p."id" AND m."tenantId" = p."tenantId" AND m."type" = 'image'
                  ORDER BY m."position" LIMIT 1) AS "coverCloudinaryId"
         ${FROM} ${allJoins}
         WHERE ${where}
         ORDER BY ${orderBy}
         LIMIT ${String(Math.trunc(plan.limit))} OFFSET ${String(Math.trunc(plan.offset))}`,
    rowsBind: bind,
  };
}

/** Conteos de una pagina del listado (`leadCount`, `visits30d`). Las visitas son en tiempo real: siempre hay un numero. */
export interface ListingPageStats {
  leadCount: Map<string, number>;
  visits: Map<string, number>;
}

export function createListingRepository(sequelize: Sequelize) {
  const query = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  return {
    /** Una pagina del listado del panel y el total con los mismos filtros (D40: filtros y orden por columna en SQL). */
    async search(plan: ListingSearchPlan): Promise<{ rows: ListingSearchRow[]; total: number }> {
      const built = buildListingSearch(requireTenantId(), plan);
      const total = await query<{ total: string }>(built.countSql, built.countBind);
      const rows = await query<RawListingRow>(built.rowsSql, built.rowsBind);
      return {
        rows: rows.map((row) => ({
          ...row,
          priceAmount: row.priceAmount === null ? null : Number(row.priceAmount),
        })),
        total: Number(total[0]?.total ?? 0),
      };
    },

    /**
     * `leadCount` y `visits30d` de las publicaciones de UNA pagina del listado, en una sola consulta (sin N+1): leads del
     * tenant por publicacion y visitas (`property_view`) entre `fromDay` y `toDay` (dias de `Tenant.timezone`): los dias ya
     * resumidos salen de `MetricSummary` y los que todavia no tienen marcador (`open`) se agregan en vivo del crudo con la
     * misma regla del resumen (tiempo real, D3). Siempre con `tenantId`.
     */
    async pageStats(
      listingIds: readonly string[],
      fromDay: string,
      toDay: string,
      open: readonly OpenWindow[],
    ): Promise<ListingPageStats> {
      if (listingIds.length === 0) return { leadCount: new Map(), visits: new Map() };
      const bind: unknown[] = [requireTenantId(), fromDay, toDay, [...listingIds]];
      const head = withSummarySource(open, bind);
      const rows = await query<{ id: string; leadCount: string; visits: string }>(
        `${head}, page AS (SELECT unnest($4::uuid[]) AS "id"),
              leads AS (
                SELECT "listingId" AS "id", count(*) AS "n" FROM "Lead"
                WHERE "tenantId" = $1::uuid AND "listingId" = ANY($4::uuid[]) GROUP BY "listingId"),
              views AS (
                SELECT "entityId" AS "id", sum("count") AS "n" FROM "ms"
                WHERE "tenantId" = $1::uuid AND "entityId" = ANY($4::uuid[]) AND "eventType" = 'property_view'
                  AND "day" BETWEEN $2::date AND $3::date GROUP BY "entityId")
         SELECT page."id", COALESCE(leads."n", 0)::text AS "leadCount", COALESCE(views."n", 0)::text AS "visits"
         FROM page LEFT JOIN leads ON leads."id" = page."id" LEFT JOIN views ON views."id" = page."id"`,
        bind,
      );
      return {
        leadCount: new Map(rows.map((row) => [row.id, Number(row.leadCount)])),
        visits: new Map(rows.map((row) => [row.id, Number(row.visits)])),
      };
    },

    /**
     * Serializa la asignacion de slugs de un idioma dentro del tenant: dos altas simultaneas con el mismo
     * titulo no calculan el mismo slug. Es un lock de transaccion (se libera con el commit o el rollback).
     */
    async lockSlugSpace(locale: ListingLocale): Promise<void> {
      await query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [
        `listing-slug:${requireTenantId()}:${locale}`,
      ]);
    },

    /** De los candidatos, los slugs que el tenant ya usa en ese idioma (sin contar la traduccion `excludeId`). */
    async findTakenSlugs(
      locale: ListingLocale,
      candidates: readonly string[],
      excludeTranslationId?: string,
    ): Promise<Set<string>> {
      const rows = await query<{ slug: string }>(
        `SELECT "slug" FROM "ListingTranslation"
         WHERE "tenantId" = $1::uuid AND "locale" = $2::text AND "slug" = ANY($3::text[])
           AND ($4::uuid IS NULL OR "id" <> $4::uuid)`,
        [requireTenantId(), locale, [...candidates], excludeTranslationId ?? null],
      );
      return new Set(rows.map((row) => row.slug));
    },
  };
}

export type ListingRepository = ReturnType<typeof createListingRepository>;
