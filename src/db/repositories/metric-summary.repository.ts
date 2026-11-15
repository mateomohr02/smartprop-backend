import {
  utcDayKey,
  type DayKey,
  type ListingOperation,
  type PriceCurrency,
  type SearchBedroomsBucket,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * SQL del resumen nocturno de metricas (L06, M6-03). TODO corre en la transaccion del contexto de UN tenant
 * (`app.tenant_id` fijado: RLS filtra) y cada sentencia filtra ademas por `tenantId`. Todo dato viaja como parametro
 * `$n`; ningun identificador sale de un dato. Nunca lee ni guarda IP, user-agent, URL o referrer (no existen en las
 * tablas): lo unico del visitante que toca es el hash diario, solo para contar unicos.
 */

export interface DayMarker {
  day: DayKey;
  timezone: string;
  windowStart: Date;
  windowEnd: Date;
}

export interface DayTotals {
  events: number;
  searches: number;
  uniqueVisitors: number;
}

/** Busquedas crudas agrupadas por sus filtros tal como los mando el sitio (slugs, sin rangos). */
export interface RawSearchGroup {
  operation: ListingOperation | null;
  propertyType: string | null;
  locality: string | null;
  neighborhood: string | null;
  currency: PriceCurrency | null;
  priceMin: number | null;
  priceMax: number | null;
  bedrooms: number | null;
  searches: number;
  zeroResults: number;
}

export interface SearchSummaryUpsert {
  operation: ListingOperation | null;
  propertyTypeId: string | null;
  localityId: string | null;
  neighborhoodId: string | null;
  bedroomsBucket: SearchBedroomsBucket;
  currency: PriceCurrency | null;
  priceMin: number | null;
  priceMax: number | null;
  searches: number;
  zeroResults: number;
}

export interface ActiveLocality {
  localityId: string;
  slug: string;
  provinceSlug: string;
  departmentSlug: string;
}

export interface MetricSummaryRepository {
  /** Ultimo dia resumido del tenant (el de la ventana mas reciente), o `null` si nunca se resumio. */
  lastMarker(tenantId: string): Promise<DayMarker | null>;
  marker(tenantId: string, day: DayKey): Promise<DayMarker | null>;
  /** Instante del evento o busqueda cruda mas antiguo del tenant, o `null` si no hay. */
  earliestEvent(tenantId: string): Promise<Date | null>;
  /** `UPSERT` del agregado de eventos de la ventana en `MetricSummary` (idempotente). Devuelve las filas escritas. */
  upsertEventSummary(tenantId: string, window: DayMarker): Promise<number>;
  /** Totales del dia: eventos, busquedas y visitantes unicos (con `page_view`) de la ventana. */
  dayTotals(tenantId: string, window: DayMarker): Promise<DayTotals>;
  searchGroups(tenantId: string, window: DayMarker): Promise<RawSearchGroup[]>;
  upsertSearchSummary(
    tenantId: string,
    day: DayKey,
    rows: readonly SearchSummaryUpsert[],
  ): Promise<void>;
  /** Marca el dia como resumido (con su ventana UTC); idempotente. */
  saveMarker(tenantId: string, window: DayMarker, totals: DayTotals): Promise<void>;
  // Resolucion de slugs a ids (catalogos globales; el tenant solo lee).
  propertyTypeIds(slugs: readonly string[]): Promise<Map<string, string>>;
  activeLocalities(tenantId: string): Promise<ActiveLocality[]>;
  catalogLocalityIds(slugs: readonly string[]): Promise<Map<string, string[]>>;
  neighborhoodIds(
    localityIds: readonly string[],
    slugs: readonly string[],
  ): Promise<Map<string, string>>;
  /**
   * Retencion (MET-07): borra el crudo del tenant con dia UTC ANTERIOR a `keepFromDay` que una ventana de un dia
   * ya resumido cubre. Lo no cubierto (cron caido, dia sin marcador) NO se toca.
   */
  deleteSummarizedRaw(
    tenantId: string,
    keepFromDay: DayKey,
  ): Promise<{ events: number; searches: number }>;
}

interface MarkerRow {
  day: string;
  timezone: string;
  windowStart: Date;
  windowEnd: Date;
}

const toMarker = (row: MarkerRow): DayMarker => ({
  day: row.day,
  timezone: row.timezone,
  windowStart: new Date(row.windowStart),
  windowEnd: new Date(row.windowEnd),
});

const numberOrNull = (value: string | number | null): number | null =>
  value === null ? null : Number(value);

export function createMetricSummaryRepository(sequelize: Sequelize): MetricSummaryRepository {
  const transaction = () => requireContext().transaction;
  const select = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, { bind, type: QueryTypes.SELECT, transaction: transaction() });
  const exec = async (sql: string, bind: unknown[]): Promise<number> => {
    const [, meta] = await sequelize.query(sql, { bind, transaction: transaction() });
    return (meta as { rowCount?: number }).rowCount ?? 0;
  };
  /** Dias UTC que cubre la ventana (poda de particiones): del dia de `start` al de `end`, ambos incluidos. */
  const utcRange = (window: DayMarker): [DayKey, DayKey] => [
    utcDayKey(window.windowStart),
    utcDayKey(window.windowEnd),
  ];

  return {
    async lastMarker(tenantId) {
      const rows = await select<MarkerRow>(
        `SELECT "day"::text AS "day", "timezone", "windowStart", "windowEnd"
         FROM "MetricSummaryDay" WHERE "tenantId" = $1::uuid ORDER BY "day" DESC LIMIT 1`,
        [tenantId],
      );
      return rows[0] ? toMarker(rows[0]) : null;
    },

    async marker(tenantId, day) {
      const rows = await select<MarkerRow>(
        `SELECT "day"::text AS "day", "timezone", "windowStart", "windowEnd"
         FROM "MetricSummaryDay" WHERE "tenantId" = $1::uuid AND "day" = $2::date`,
        [tenantId, day],
      );
      return rows[0] ? toMarker(rows[0]) : null;
    },

    async earliestEvent(tenantId) {
      const rows = await select<{ at: Date | null }>(
        `SELECT LEAST(
                  (SELECT min("occurredAt") FROM "MetricEvent" WHERE "tenantId" = $1::uuid),
                  (SELECT min("occurredAt") FROM "SearchEvent" WHERE "tenantId" = $1::uuid)
                ) AS "at"`,
        [tenantId],
      );
      return rows[0]?.at ? new Date(rows[0].at) : null;
    },

    upsertEventSummary(tenantId, window) {
      const [fromDay, toDay] = utcRange(window);
      // `entries`: visitas que empezaron en esa pagina = `page_view` con atribucion (solo el evento de entrada la lleva).
      return exec(
        `INSERT INTO "MetricSummary" ("tenantId", "day", "eventType", "pageType", "section", "entityId", "channel",
           "platform", "campaign", "device", "locale", "country", "region", "count", "uniqueVisitors", "entries")
         SELECT e."tenantId", $2::date, e."eventType", e."pageType", e."section", COALESCE(e."listingId", e."postId"),
                e."channel", e."platform", e."campaign", e."device", e."locale", e."country", e."region",
                count(*)::int, count(DISTINCT e."visitorDayHash")::int,
                (count(*) FILTER (WHERE e."eventType" = 'page_view' AND e."channel" IS NOT NULL))::int
         FROM "MetricEvent" e
         WHERE e."tenantId" = $1::uuid AND e."day" BETWEEN $3::date AND $4::date
           AND e."occurredAt" >= $5::timestamptz AND e."occurredAt" < $6::timestamptz
         GROUP BY e."tenantId", e."eventType", e."pageType", e."section", COALESCE(e."listingId", e."postId"),
                  e."channel", e."platform", e."campaign", e."device", e."locale", e."country", e."region"
         ON CONFLICT ON CONSTRAINT "MetricSummary_key" DO UPDATE
           SET "count" = EXCLUDED."count", "uniqueVisitors" = EXCLUDED."uniqueVisitors",
               "entries" = EXCLUDED."entries", "updatedAt" = now()`,
        [tenantId, window.day, fromDay, toDay, window.windowStart, window.windowEnd],
      );
    },

    async dayTotals(tenantId, window) {
      const [fromDay, toDay] = utcRange(window);
      const bind = [tenantId, fromDay, toDay, window.windowStart, window.windowEnd];
      const events = await select<{ events: number; visitors: number }>(
        `SELECT count(*)::int AS "events",
                (count(DISTINCT "visitorDayHash") FILTER (WHERE "eventType" = 'page_view'))::int AS "visitors"
         FROM "MetricEvent"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date
           AND "occurredAt" >= $4::timestamptz AND "occurredAt" < $5::timestamptz`,
        bind,
      );
      const searches = await select<{ searches: number }>(
        `SELECT count(*)::int AS "searches" FROM "SearchEvent"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date
           AND "occurredAt" >= $4::timestamptz AND "occurredAt" < $5::timestamptz`,
        bind,
      );
      return {
        events: events[0]?.events ?? 0,
        uniqueVisitors: events[0]?.visitors ?? 0,
        searches: searches[0]?.searches ?? 0,
      };
    },

    async searchGroups(tenantId, window) {
      const [fromDay, toDay] = utcRange(window);
      const rows = await select<
        Omit<RawSearchGroup, "priceMin" | "priceMax"> & {
          priceMin: string | null;
          priceMax: string | null;
        }
      >(
        `SELECT "operation", "propertyType", "locality", "neighborhood", "currency", "priceMin", "priceMax",
                "bedrooms", count(*)::int AS "searches",
                (count(*) FILTER (WHERE "resultCount" = 0))::int AS "zeroResults"
         FROM "SearchEvent"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date
           AND "occurredAt" >= $4::timestamptz AND "occurredAt" < $5::timestamptz
         GROUP BY "operation", "propertyType", "locality", "neighborhood", "currency", "priceMin", "priceMax",
                  "bedrooms"`,
        [tenantId, fromDay, toDay, window.windowStart, window.windowEnd],
      );
      return rows.map((row) => ({
        ...row,
        priceMin: numberOrNull(row.priceMin),
        priceMax: numberOrNull(row.priceMax),
      }));
    },

    async upsertSearchSummary(tenantId, day, rows) {
      for (const row of rows) {
        await exec(
          `INSERT INTO "SearchSummary" ("tenantId", "day", "operation", "propertyTypeId", "localityId",
             "neighborhoodId", "bedroomsBucket", "currency", "priceMin", "priceMax", "searches", "zeroResults")
           VALUES ($1::uuid, $2::date, $3, $4::uuid, $5::uuid, $6::uuid, $7, $8, $9::bigint, $10::bigint,
                   $11::integer, $12::integer)
           ON CONFLICT ON CONSTRAINT "SearchSummary_key" DO UPDATE
             SET "searches" = EXCLUDED."searches", "zeroResults" = EXCLUDED."zeroResults", "updatedAt" = now()`,
          [
            tenantId,
            day,
            row.operation,
            row.propertyTypeId,
            row.localityId,
            row.neighborhoodId,
            row.bedroomsBucket,
            row.currency,
            row.priceMin,
            row.priceMax,
            row.searches,
            row.zeroResults,
          ],
        );
      }
    },

    async saveMarker(tenantId, window, totals) {
      await exec(
        `INSERT INTO "MetricSummaryDay" ("tenantId", "day", "timezone", "windowStart", "windowEnd", "events",
           "searches", "uniqueVisitors")
         VALUES ($1::uuid, $2::date, $3, $4::timestamptz, $5::timestamptz, $6::integer, $7::integer, $8::integer)
         ON CONFLICT ("tenantId", "day") DO UPDATE
           SET "events" = EXCLUDED."events", "searches" = EXCLUDED."searches",
               "uniqueVisitors" = EXCLUDED."uniqueVisitors", "summarizedAt" = now()`,
        [
          tenantId,
          window.day,
          window.timezone,
          window.windowStart,
          window.windowEnd,
          totals.events,
          totals.searches,
          totals.uniqueVisitors,
        ],
      );
    },

    async propertyTypeIds(slugs) {
      if (slugs.length === 0) return new Map();
      const rows = await select<{ id: string; slug: string }>(
        `SELECT "id", "slug" FROM "PropertyType" WHERE "slug" = ANY($1::text[])`,
        [[...slugs]],
      );
      return new Map(rows.map((row) => [row.slug, row.id]));
    },

    async activeLocalities(tenantId) {
      return select<ActiveLocality>(
        `SELECT DISTINCT loc."id" AS "localityId", loc."slug", prov."slug" AS "provinceSlug",
                dep."slug" AS "departmentSlug"
         FROM "Listing" l
         JOIN "Property" p ON p."id" = l."propertyId" AND p."tenantId" = l."tenantId"
         JOIN "Locality" loc ON loc."id" = p."localityId"
         JOIN "Department" dep ON dep."id" = loc."departmentId"
         JOIN "Province" prov ON prov."id" = dep."provinceId"
         WHERE l."tenantId" = $1::uuid AND l."status" = 'published'`,
        [tenantId],
      );
    },

    async catalogLocalityIds(slugs) {
      const out = new Map<string, string[]>();
      if (slugs.length === 0) return out;
      const rows = await select<{ id: string; slug: string }>(
        `SELECT "id", "slug" FROM "Locality" WHERE "slug" = ANY($1::text[])`,
        [[...slugs]],
      );
      for (const row of rows) out.set(row.slug, [...(out.get(row.slug) ?? []), row.id]);
      return out;
    },

    async neighborhoodIds(localityIds, slugs) {
      if (localityIds.length === 0 || slugs.length === 0) return new Map();
      // Un barrio fusionado (alias) resuelve a su destino (D9): el resumen cuenta bajo el barrio vigente.
      const rows = await select<{ localityId: string; slug: string; id: string }>(
        `SELECT n."localityId", n."slug", COALESCE(n."aliasOfId", n."id") AS "id"
         FROM "Neighborhood" n
         WHERE n."localityId" = ANY($1::uuid[]) AND n."slug" = ANY($2::text[]) AND n."reviewStatus" = 'approved'`,
        [[...localityIds], [...slugs]],
      );
      return new Map(rows.map((row) => [`${row.localityId}|${row.slug}`, row.id]));
    },

    async deleteSummarizedRaw(tenantId, keepFromDay) {
      const covered = `EXISTS (SELECT 1 FROM "MetricSummaryDay" s
                               WHERE s."tenantId" = $1::uuid AND x."occurredAt" >= s."windowStart"
                                 AND x."occurredAt" < s."windowEnd")`;
      const events = await exec(
        `DELETE FROM "MetricEvent" x
         WHERE x."tenantId" = $1::uuid AND x."day" < $2::date AND ${covered}`,
        [tenantId, keepFromDay],
      );
      const searches = await exec(
        `DELETE FROM "SearchEvent" x
         WHERE x."tenantId" = $1::uuid AND x."day" < $2::date AND ${covered}`,
        [tenantId, keepFromDay],
      );
      return { events, searches };
    },
  };
}
