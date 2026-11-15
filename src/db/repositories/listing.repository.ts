import type {
  ListingClosedReason,
  ListingLocale,
  ListingOperation,
  ListingStatus,
  PriceCurrency,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";

/**
 * Acceso SQL de las publicaciones: el listado del panel (con joins) y la asignacion de slugs. SQL crudo
 * permitido solo aca. Todo corre en la transaccion del contexto (RLS filtra por tenant) y ademas lleva
 * `tenantId = $1` explicito, con el del contexto (nunca el del request). Nada del usuario se interpola:
 * el texto y los filtros viajan como parametros; lo unico que se compone son fragmentos fijos.
 */

export const LISTING_SORT_COLUMNS = {
  createdAt: 'l."createdAt"',
  updatedAt: 'l."updatedAt"',
  publishedAt: 'l."publishedAt"',
  price: 'l."priceAmount"',
} as const;

export interface ListingSearchPlan {
  q?: string | undefined;
  status?: ListingStatus | undefined;
  operation?: ListingOperation | undefined;
  propertyTypeId?: string | undefined;
  localityId?: string | undefined;
  agentId?: string | undefined;
  sort: keyof typeof LISTING_SORT_COLUMNS;
  order: "asc" | "desc";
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

/** Conteos de una pagina del listado (`leadCount`, `visits30d`). `visits` es `null` si el tenant aun no tiene dias resumidos. */
export interface ListingPageStats {
  leadCount: Map<string, number>;
  visits: Map<string, number> | null;
}

export function createListingRepository(sequelize: Sequelize) {
  const query = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  return {
    /** Una pagina del listado del panel y el total con los mismos filtros. */
    async search(plan: ListingSearchPlan): Promise<{ rows: ListingSearchRow[]; total: number }> {
      const { where, bind } = buildListingFilter(requireTenantId(), plan);
      const column = LISTING_SORT_COLUMNS[plan.sort];
      const direction = plan.order === "asc" ? "ASC" : "DESC";
      const total = await query<{ total: string }>(
        `SELECT count(*)::text AS total ${FROM} WHERE ${where}`,
        bind,
      );
      const rows = await query<RawListingRow>(
        `SELECT l."id", l."propertyId", l."operation", l."status", l."closedReason", l."priceAmount",
                l."priceCurrency", l."priceVisible", l."isFeatured", l."agentId", u."name" AS "agentName",
                l."publishedAt", l."closedAt", l."updatedAt", p."localityId", loc."name" AS "localityName",
                (SELECT t."title" FROM "ListingTranslation" t
                  WHERE t."listingId" = l."id" AND t."tenantId" = l."tenantId"
                  ORDER BY (t."locale" = 'es') DESC, t."locale" LIMIT 1) AS "title",
                (SELECT m."cloudinaryId" FROM "PropertyMedia" m
                  WHERE m."propertyId" = p."id" AND m."tenantId" = p."tenantId" AND m."type" = 'image'
                  ORDER BY m."position" LIMIT 1) AS "coverCloudinaryId"
         ${FROM}
         WHERE ${where}
         ORDER BY ${column} ${direction} NULLS LAST, l."id"
         LIMIT ${String(plan.limit)} OFFSET ${String(plan.offset)}`,
        bind,
      );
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
     * tenant por publicacion y visitas (`property_view`) ya resumidas en `MetricSummary` entre `fromDay` y `toDay` (dias de
     * `Tenant.timezone`). Siempre con `tenantId`. Sin ningun dia resumido (`MetricSummaryDay`) las visitas no estan
     * disponibles: `visits` es `null` (el panel muestra "—", nunca 0).
     */
    async pageStats(
      listingIds: readonly string[],
      fromDay: string,
      toDay: string,
    ): Promise<ListingPageStats> {
      if (listingIds.length === 0) return { leadCount: new Map(), visits: new Map() };
      const rows = await query<{
        id: string;
        leadCount: string;
        visits: string;
        hasSummaries: boolean;
      }>(
        `WITH page AS (SELECT unnest($2::uuid[]) AS "id"),
              leads AS (
                SELECT "listingId" AS "id", count(*) AS "n" FROM "Lead"
                WHERE "tenantId" = $1::uuid AND "listingId" = ANY($2::uuid[]) GROUP BY "listingId"),
              views AS (
                SELECT "entityId" AS "id", sum("count") AS "n" FROM "MetricSummary"
                WHERE "tenantId" = $1::uuid AND "entityId" = ANY($2::uuid[]) AND "eventType" = 'property_view'
                  AND "day" BETWEEN $3::date AND $4::date GROUP BY "entityId")
         SELECT page."id", COALESCE(leads."n", 0)::text AS "leadCount", COALESCE(views."n", 0)::text AS "visits",
                EXISTS (SELECT 1 FROM "MetricSummaryDay" d WHERE d."tenantId" = $1::uuid) AS "hasSummaries"
         FROM page LEFT JOIN leads ON leads."id" = page."id" LEFT JOIN views ON views."id" = page."id"`,
        [requireTenantId(), [...listingIds], fromDay, toDay],
      );
      const hasSummaries = rows.some((row) => row.hasSummaries);
      return {
        leadCount: new Map(rows.map((row) => [row.id, Number(row.leadCount)])),
        visits: hasSummaries ? new Map(rows.map((row) => [row.id, Number(row.visits)])) : null,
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
