import {
  MIN_UNIQUE_VISITORS_PER_CELL,
  UNMET_DEMAND_TABLE_COLUMNS,
  type DayKey,
  type LeadLostReason,
  type LeadSource,
  type ListingOperation,
  type MetricDimension,
  type MetricPageType,
  type PriceCurrency,
  type SearchBedroomsBucket,
  type TableFilters,
  type TableSort,
  type TrafficChannel,
  type TrafficPlatform,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";
import {
  UNIQUE_VISITORS_SQL,
  manyWindows,
  utcBounds,
  withSummarySource,
  type OpenWindow,
} from "./metric-aggregate.sql.js";
import { createBinder, createTableSql, type SqlDictionary } from "../table-query.sql.js";
import type { SearchSummaryUpsert } from "./metric-summary.repository.js";

/**
 * Lecturas del panel de metricas (P1, P6; M6-03). Todo corre en la transaccion del contexto del request (`app.tenant_id`
 * fijado: RLS filtra) y cada consulta filtra ADEMAS por `tenantId`. Las columnas por las que se agrupa salen de una lista
 * cerrada (`DIMENSION_COLUMNS`), nunca de un dato del request; todo valor viaja como parametro `$n`. Solo agregados:
 * nada de datos personales ni del hash diario del visitante.
 */

/** Dimension del resumen -> columna de `MetricSummary` (lista cerrada: es lo unico que se interpola en el SQL). */
const DIMENSION_COLUMNS: Record<MetricDimension, string> = {
  channel: "channel",
  platform: "platform",
  campaign: "campaign",
  device: "device",
  locale: "locale",
  country: "country",
  region: "region",
  pageType: "pageType",
  section: "section",
};

/** Dimension -> columna de `Lead` (los leads solo conocen estas cinco; el resto no se cruza con leads). */
const LEAD_COLUMNS: Partial<Record<MetricDimension, string>> = {
  channel: "channel",
  platform: "platform",
  campaign: "campaign",
  pageType: "landingPageType",
  locale: "locale",
};

/**
 * Visitantes unicos de un dia sobre las filas de `"ms"` de un mismo grupo (`GROUP BY "day", ...`). El resumen guarda unicos
 * por fila fina (el evento de ENTRADA lleva atribucion y las vistas internas no, asi que un visitante puede estar en dos
 * filas): no se pueden deduplicar entre filas. Se SUMAN (cota superior: solo cuenta dos veces a quien entro por esa pagina
 * y la volvio a ver el mismo dia) y se topean con las vistas del grupo. Lo mismo vale para el dia abierto (en vivo) y el
 * resumido: es la regla de `metric-aggregate.sql.ts` aplicada sobre `"ms"`.
 */
const DAILY_UNIQUE_SQL = `LEAST(sum("uniqueVisitors"), sum("count"))`;

/** Etiqueta con que se agrupan las campanias menos frecuentes (los parentesis no pasan la regex de campania: no choca). */
export const OTHER_CAMPAIGNS = "(otros)";
/** Campanias distintas que se muestran antes de agrupar el resto en "otros". */
export const MAX_TRAFFIC_CAMPAIGNS = 20;
/** Grupos que se traen antes de aplicar RT-12 y el limite de filas (acota la memoria). */
export const TRAFFIC_FETCH_CAP = 5000;

export interface DailyViews {
  day: DayKey;
  pageViews: number;
  /** D33: entradas al sitio del dia. */
  visits: number;
}

/** D33: paginas vistas por tipo de pagina (D3 no guarda URLs). `uniqueVisitors` es la suma de los unicos diarios. */
export interface PageViewsByPage {
  pageType: MetricPageType;
  pageViews: number;
  uniqueVisitors: number;
}

/** D34: metricas de UNA publicacion en un rango. Vistas sin origen = "direct" (D42); `channel` nulo = lead manual. */
export interface ListingMetricsCounts {
  searchImpressions: number;
  detailViews: number;
  uniqueVisitors: number;
  leads: number;
  byChannel: Array<{ channel: TrafficChannel | null; detailViews: number; leads: number }>;
  byCampaign: Array<{ campaign: string | null; detailViews: number; leads: number }>;
}

/** D39: conteo de un dia para una atribucion (la clase de origen la deriva el servicio con `metricSourceOf`). */
export interface SourceDayRow {
  day: DayKey;
  channel: TrafficChannel | null;
  platform: TrafficPlatform | null;
  count: number;
}

export interface DailyVisitors {
  day: DayKey;
  uniqueVisitors: number;
}

export interface TrafficGroupRow {
  dimensions: Partial<Record<MetricDimension, string | null>>;
  pageViews: number;
  uniqueVisitors: number;
  /** Cota INFERIOR de los visitantes unicos del grupo (la usa RT-12): nunca sobrestima. */
  visitorsLowerBound: number;
  entries: number;
}

export interface LeadGroupCount {
  key: string;
  leads: number;
  won: number;
}

export interface FunnelCounts {
  views: number;
  whatsappClicks: number;
  phoneClicks: number;
  contactClicks: number;
  shares: number;
  leads: number;
  won: number;
  visitsScheduled: number;
  visitsCompleted: number;
}

export interface LeadsPerformance {
  received: number;
  open: number;
  won: number;
  lost: number;
  bySource: Array<{ source: LeadSource; count: number }>;
}

export interface FirstResponseStats {
  sampleSize: number;
  averageSeconds: number | null;
  medianSeconds: number | null;
}

/** D40: estado de la tabla "lo que buscan y no tenes" (ya validado contra la lista blanca). */
export interface UnmetTableState {
  sorts: readonly TableSort[];
  filters: TableFilters<typeof UNMET_DEMAND_TABLE_COLUMNS>;
}

/**
 * D40: campo -> columna del agrupado `g` de la consulta de demanda insatisfecha. `searches` y `zeroResults` son las sumas
 * del grupo (se filtran y ordenan sobre TODOS los grupos, no solo la pagina).
 */
export const UNMET_SQL_COLUMNS: SqlDictionary = {
  operation: { expr: `g."operation"` },
  searches: { expr: `g."searches"` },
  zeroResults: { expr: `g."zeroResults"` },
};

/** Desempate fijo de la demanda insatisfecha (el orden anterior detras del pedido por el usuario). */
export const UNMET_DEFAULT_TIEBREAK = `g."searches" DESC, g."operation", g."propertyTypeId", g."localityId",
                  g."neighborhoodId", g."bedroomsBucket", g."currency", g."priceMin"`;

export interface UnmetRow {
  operation: ListingOperation | null;
  propertyTypeId: string | null;
  propertyTypeName: string | null;
  localityId: string | null;
  localityName: string | null;
  neighborhoodId: string | null;
  neighborhoodName: string | null;
  bedroomsBucket: SearchBedroomsBucket;
  currency: PriceCurrency | null;
  priceMin: number | null;
  priceMax: number | null;
  searches: number;
  zeroResults: number;
}

/** Estado del resumen de un rango: que dias ya tienen marcador y cual fue el ultimo del tenant (para encadenar ventanas). */
export interface SummaryState {
  marked: DayKey[];
  last: { day: DayKey; windowEnd: Date } | null;
}

/**
 * Las lecturas de `MetricSummary` reciben `open`: las ventanas de los dias del rango que todavia NO tienen marcador. Esos
 * dias se agregan en vivo del crudo con la MISMA regla del resumen nocturno (`metric-aggregate.sql.ts`) y se suman a los
 * dias ya resumidos: el panel muestra el dia en curso sin esperar al cron.
 */
export interface MetricQueryRepository {
  /** Marcadores del rango y ultimo marcador del tenant. */
  summaryState(tenantId: string, from: DayKey, to: DayKey): Promise<SummaryState>;
  /** Hay algun evento o busqueda cruda del tenant en `[start, end)`? (para avisar solo si el tope dejo datos afuera). */
  hasRawBetween(tenantId: string, start: Date, end: Date): Promise<boolean>;
  dailyViews(
    tenantId: string,
    from: DayKey,
    to: DayKey,
    open: readonly OpenWindow[],
  ): Promise<DailyViews[]>;
  dailyVisitors(
    tenantId: string,
    from: DayKey,
    to: DayKey,
    open: readonly OpenWindow[],
  ): Promise<DailyVisitors[]>;
  /**
   * D39: visitas (D33: entradas al sitio) por dia y atribucion (`channel` + `platform`; sin canal = "direct", D42). Dias
   * resumidos + dias abiertos en vivo con el MISMO SQL (paridad): la pagina arma las barras apiladas por origen.
   */
  visitsBySource(
    tenantId: string,
    from: DayKey,
    to: DayKey,
    open: readonly OpenWindow[],
  ): Promise<SourceDayRow[]>;
  /** D39: vistas del detalle (`property_view`) de UNA publicacion por dia y atribucion. Misma regla que `visitsBySource`. */
  detailViewsBySource(
    tenantId: string,
    listingId: string,
    from: DayKey,
    to: DayKey,
    open: readonly OpenWindow[],
  ): Promise<SourceDayRow[]>;
  /** D33: paginas vistas por tipo de pagina, de mas a menos vistas. */
  pageViewsByPage(
    tenantId: string,
    from: DayKey,
    to: DayKey,
    open: readonly OpenWindow[],
  ): Promise<PageViewsByPage[]>;
  /** D34: metricas de una publicacion (`start`/`end`: ventana UTC del rango, para los leads). */
  listingMetrics(
    tenantId: string,
    listingId: string,
    from: DayKey,
    to: DayKey,
    start: Date,
    end: Date,
    open: readonly OpenWindow[],
  ): Promise<ListingMetricsCounts>;
  /** Conteo por tipo de evento (solo los pedidos) en el rango. */
  eventCounts(
    tenantId: string,
    from: DayKey,
    to: DayKey,
    eventTypes: readonly string[],
    open: readonly OpenWindow[],
  ): Promise<Map<string, number>>;
  topListings(
    tenantId: string,
    from: DayKey,
    to: DayKey,
    limit: number,
    open: readonly OpenWindow[],
  ): Promise<Array<{ listingId: string; views: number }>>;
  listingTitles(tenantId: string, listingIds: readonly string[]): Promise<Map<string, string>>;
  /** Leads creados por dia local (en `timezone`) dentro de `[start, end)`. */
  leadsPerDay(
    tenantId: string,
    timezone: string,
    start: Date,
    end: Date,
  ): Promise<Array<{ day: DayKey; leads: number }>>;
  topCampaigns(
    tenantId: string,
    from: DayKey,
    to: DayKey,
    eventType: string,
    limit: number,
    open: readonly OpenWindow[],
  ): Promise<string[]>;
  traffic(
    tenantId: string,
    from: DayKey,
    to: DayKey,
    eventType: string,
    groupBy: readonly MetricDimension[],
    topCampaigns: readonly string[] | null,
    /** RT-12: oculta cada celda-DIA con menos de 3 visitantes unicos (cota inferior) ANTES de sumar los dias. */
    maskDaily: boolean,
    open: readonly OpenWindow[],
  ): Promise<{ rows: TrafficGroupRow[]; anyHidden: boolean }>;
  leadGroups(
    tenantId: string,
    start: Date,
    end: Date,
    groupBy: readonly MetricDimension[],
    topCampaigns: readonly string[] | null,
  ): Promise<LeadGroupCount[]>;
  funnel(
    tenantId: string,
    listingId: string,
    from: DayKey,
    to: DayKey,
    start: Date,
    end: Date,
    open: readonly OpenWindow[],
  ): Promise<FunnelCounts>;
  leadsPerformance(tenantId: string, start: Date, end: Date): Promise<LeadsPerformance>;
  firstResponse(tenantId: string, start: Date, end: Date): Promise<FirstResponseStats>;
  lostReasons(
    tenantId: string,
    start: Date,
    end: Date,
  ): Promise<Array<{ reason: LeadLostReason; count: number }>>;
  unmet(
    tenantId: string,
    from: DayKey,
    to: DayKey,
    limit: number,
    offset: number,
    /** Busquedas de los dias sin marcador, ya agregadas y resueltas a ids con la regla del resumen. */
    live: readonly SearchSummaryUpsert[],
    /** Dias abiertos que `live` ya cubre: la parte resumida los excluye (un dia nunca se cuenta dos veces). */
    openDays: readonly DayKey[],
    /** D40: orden y filtros por columna (lista blanca `UNMET_DEMAND_TABLE_COLUMNS`). Sin esto rige el orden por defecto. */
    table?: UnmetTableState,
  ): Promise<{ rows: UnmetRow[]; total: number }>;
  rejections(
    tenantId: string,
    from: DayKey,
    to: DayKey,
  ): Promise<Array<{ day: DayKey; reason: string; count: number }>>;
}

export function createMetricQueryRepository(sequelize: Sequelize): MetricQueryRepository {
  const select = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });
  const columns = (groupBy: readonly MetricDimension[], table: "summary" | "lead"): string[] =>
    groupBy.map((dimension) => {
      const column = table === "summary" ? DIMENSION_COLUMNS[dimension] : LEAD_COLUMNS[dimension];
      if (!column) throw new Error("Dimension sin columna");
      return column;
    });
  /** Expresion de una columna; la campania se topea (las menos frecuentes se agrupan en "otros"). */
  const expression = (column: string, alias: string, bindIndex: number | null): string =>
    column === "campaign" && bindIndex !== null
      ? `CASE WHEN x."campaign" IS NULL THEN NULL WHEN x."campaign" = ANY($${String(bindIndex)}::text[]) THEN x."campaign" ELSE '${OTHER_CAMPAIGNS}' END AS "${alias}"`
      : `x."${column}" AS "${alias}"`;

  return {
    async summaryState(tenantId, from, to) {
      const marked = await select<{ day: DayKey }>(
        `SELECT "day"::text AS "day" FROM "MetricSummaryDay"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date`,
        [tenantId, from, to],
      );
      const last = await select<{ day: DayKey; windowEnd: Date }>(
        `SELECT "day"::text AS "day", "windowEnd" FROM "MetricSummaryDay"
         WHERE "tenantId" = $1::uuid ORDER BY "day" DESC LIMIT 1`,
        [tenantId],
      );
      return {
        marked: marked.map((row) => row.day),
        last: last[0] ? { day: last[0].day, windowEnd: new Date(last[0].windowEnd) } : null,
      };
    },

    async hasRawBetween(tenantId, start, end) {
      const [fromDay, toDay] = [
        start.toISOString().slice(0, 10),
        new Date(Math.max(start.getTime(), end.getTime() - 1)).toISOString().slice(0, 10),
      ];
      const rows = await select<{ found: boolean }>(
        `SELECT (EXISTS (SELECT 1 FROM "MetricEvent"
                         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date
                           AND "occurredAt" >= $4::timestamptz AND "occurredAt" < $5::timestamptz)
                OR EXISTS (SELECT 1 FROM "SearchEvent"
                           WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date
                             AND "occurredAt" >= $4::timestamptz AND "occurredAt" < $5::timestamptz)) AS "found"`,
        [tenantId, fromDay, toDay, start, end],
      );
      return rows[0]?.found === true;
    },

    async dailyViews(tenantId, from, to, open) {
      const bind: unknown[] = [tenantId, from, to];
      const head = withSummarySource(open, bind);
      return select<DailyViews>(
        `${head}SELECT "day"::text AS "day", sum("count")::float8 AS "pageViews",
                sum("visits")::float8 AS "visits"
         FROM "ms"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date AND "eventType" = 'page_view'
         GROUP BY "day"`,
        bind,
      );
    },

    async visitsBySource(tenantId, from, to, open) {
      const bind: unknown[] = [tenantId, from, to];
      const head = withSummarySource(open, bind);
      return select<SourceDayRow>(
        `${head}SELECT "day"::text AS "day", COALESCE("channel", 'direct') AS "channel", "platform",
           sum("visits")::float8 AS "count"
         FROM "ms"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date AND "eventType" = 'page_view'
         GROUP BY "day", 2, "platform"
         HAVING sum("visits") > 0`,
        bind,
      );
    },

    async detailViewsBySource(tenantId, listingId, from, to, open) {
      const bind: unknown[] = [tenantId, from, to, listingId];
      const head = withSummarySource(open, bind);
      return select<SourceDayRow>(
        `${head}SELECT "day"::text AS "day", COALESCE("channel", 'direct') AS "channel", "platform",
           sum("count")::float8 AS "count"
         FROM "ms"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date AND "entityId" = $4::uuid
           AND "eventType" = 'property_view'
         GROUP BY "day", 2, "platform"
         HAVING sum("count") > 0`,
        bind,
      );
    },

    async dailyVisitors(tenantId, from, to, open) {
      // Dias resumidos: el marcador. Dias abiertos: el mismo conteo que guarda el marcador (hashes distintos con `page_view`).
      const bind: unknown[] = [tenantId, from, to];
      let live = "";
      if (open.length > 0) {
        const [minDay, maxDay] = utcBounds(open);
        bind.push(
          open.map((window) => window.day),
          open.map((window) => window.windowStart),
          open.map((window) => window.windowEnd),
          minDay,
          maxDay,
        );
        live = `UNION ALL
         SELECT w."day"::text AS "day", (${UNIQUE_VISITORS_SQL})::int AS "uniqueVisitors"
         FROM ${manyWindows("$4", "$5", "$6")}
         JOIN "MetricEvent" e ON e."tenantId" = $1::uuid
          AND e."occurredAt" >= w."windowStart" AND e."occurredAt" < w."windowEnd"
         WHERE e."day" BETWEEN $7::date AND $8::date
         GROUP BY w."day"`;
      }
      return select<DailyVisitors>(
        `SELECT "day"::text AS "day", "uniqueVisitors" FROM "MetricSummaryDay"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date
         ${live}`,
        bind,
      );
    },

    async pageViewsByPage(tenantId, from, to, open) {
      const bind: unknown[] = [tenantId, from, to];
      const head = withSummarySource(open, bind);
      // Unicos por dia y tipo de pagina: ver `DAILY_UNIQUE_SQL`. Se suman los dias (D3: no hay unicos de un rango).
      return select<PageViewsByPage>(
        `${head}SELECT "pageType", sum("count")::float8 AS "pageViews", sum("u")::float8 AS "uniqueVisitors" FROM (
           SELECT "day", "pageType", sum("count") AS "count", ${DAILY_UNIQUE_SQL} AS "u"
           FROM "ms"
           WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date
             AND "eventType" = 'page_view' AND "pageType" IS NOT NULL
           GROUP BY "day", "pageType"
         ) d
         GROUP BY "pageType" ORDER BY "pageViews" DESC, "pageType"`,
        bind,
      );
    },

    async listingMetrics(tenantId, listingId, from, to, start, end, open) {
      const bind: unknown[] = [tenantId, from, to, listingId];
      const head = withSummarySource(open, bind);
      // Vistas del detalle por canal y campania. Las que no traen origen (recarga, pestania nueva: D34) cuentan como
      // "direct" (D42). Los leads sin canal (carga manual) siguen en `NULL`.
      const views = await select<{
        channel: TrafficChannel | null;
        campaign: string | null;
        views: number;
      }>(
        `${head}SELECT COALESCE("channel", 'direct') AS "channel", "campaign", sum("count")::float8 AS "views" FROM "ms"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date AND "entityId" = $4::uuid
           AND "eventType" = 'property_view'
         GROUP BY 1, "campaign"`,
        bind,
      );
      const uniqueBind: unknown[] = [tenantId, from, to, listingId];
      const uniqueHead = withSummarySource(open, uniqueBind);
      const unique = await select<{ visitors: number | null }>(
        `${uniqueHead}SELECT sum("u")::float8 AS "visitors" FROM (
           SELECT "day", ${DAILY_UNIQUE_SQL} AS "u" FROM "ms"
           WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date AND "entityId" = $4::uuid
             AND "eventType" = 'property_view'
           GROUP BY "day"
         ) d`,
        uniqueBind,
      );
      const leads = await select<{
        channel: TrafficChannel | null;
        campaign: string | null;
        leads: number;
      }>(
        `SELECT "channel", "campaign", count(*)::int AS "leads" FROM "Lead"
         WHERE "tenantId" = $1::uuid AND "listingId" = $2::uuid
           AND "createdAt" >= $3::timestamptz AND "createdAt" < $4::timestamptz
         GROUP BY "channel", "campaign"`,
        [tenantId, listingId, start, end],
      );
      // Apariciones: contador diario por publicacion en dias de `Tenant.timezone` (D34); sin resumen ni crudo.
      const impressions = await select<{ total: number | null }>(
        `SELECT sum("count")::float8 AS "total" FROM "ListingImpressionDay"
         WHERE "tenantId" = $1::uuid AND "listingId" = $2::uuid AND "day" BETWEEN $3::date AND $4::date`,
        [tenantId, listingId, from, to],
      );
      const channels = new Map<
        TrafficChannel | null,
        { channel: TrafficChannel | null; detailViews: number; leads: number }
      >();
      const campaigns = new Map<
        string | null,
        { campaign: string | null; detailViews: number; leads: number }
      >();
      const channelRow = (channel: TrafficChannel | null) => {
        const row = channels.get(channel) ?? { channel, detailViews: 0, leads: 0 };
        channels.set(channel, row);
        return row;
      };
      const campaignRow = (campaign: string | null) => {
        const row = campaigns.get(campaign) ?? { campaign, detailViews: 0, leads: 0 };
        campaigns.set(campaign, row);
        return row;
      };
      for (const row of views) {
        channelRow(row.channel).detailViews += Number(row.views);
        campaignRow(row.campaign).detailViews += Number(row.views);
      }
      for (const row of leads) {
        channelRow(row.channel).leads += Number(row.leads);
        campaignRow(row.campaign).leads += Number(row.leads);
      }
      const byWeight = <T extends { detailViews: number; leads: number }>(a: T, b: T): number =>
        b.detailViews - a.detailViews || b.leads - a.leads;
      return {
        searchImpressions: Number(impressions[0]?.total ?? 0),
        detailViews: views.reduce((total, row) => total + Number(row.views), 0),
        uniqueVisitors: Number(unique[0]?.visitors ?? 0),
        leads: leads.reduce((total, row) => total + Number(row.leads), 0),
        byChannel: [...channels.values()].sort(byWeight),
        byCampaign: [...campaigns.values()].sort(byWeight),
      };
    },

    async eventCounts(tenantId, from, to, eventTypes, open) {
      const bind: unknown[] = [tenantId, from, to, [...eventTypes]];
      const head = withSummarySource(open, bind);
      const rows = await select<{ eventType: string; total: number }>(
        `${head}SELECT "eventType", sum("count")::float8 AS "total" FROM "ms"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date
           AND "eventType" = ANY($4::text[])
         GROUP BY "eventType"`,
        bind,
      );
      return new Map(rows.map((row) => [row.eventType, row.total]));
    },

    async topListings(tenantId, from, to, limit, open) {
      const bind: unknown[] = [tenantId, from, to, limit];
      const head = withSummarySource(open, bind);
      return select<{ listingId: string; views: number }>(
        `${head}SELECT "entityId" AS "listingId", sum("count")::float8 AS "views" FROM "ms"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date
           AND "eventType" = 'property_view' AND "entityId" IS NOT NULL
         GROUP BY "entityId" ORDER BY "views" DESC, "entityId" LIMIT $4::integer`,
        bind,
      );
    },

    async listingTitles(tenantId, listingIds) {
      if (listingIds.length === 0) return new Map();
      const rows = await select<{ listingId: string; title: string }>(
        `SELECT DISTINCT ON ("listingId") "listingId", "title" FROM "ListingTranslation"
         WHERE "tenantId" = $1::uuid AND "listingId" = ANY($2::uuid[])
         ORDER BY "listingId", ("locale" = 'es') DESC, "locale"`,
        [tenantId, [...listingIds]],
      );
      return new Map(rows.map((row) => [row.listingId, row.title]));
    },

    async leadsPerDay(tenantId, timezone, start, end) {
      return select<{ day: DayKey; leads: number }>(
        `SELECT ("createdAt" AT TIME ZONE $2::text)::date::text AS "day", count(*)::int AS "leads"
         FROM "Lead"
         WHERE "tenantId" = $1::uuid AND "createdAt" >= $3::timestamptz AND "createdAt" < $4::timestamptz
         GROUP BY 1`,
        [tenantId, timezone, start, end],
      );
    },

    async topCampaigns(tenantId, from, to, eventType, limit, open) {
      const bind: unknown[] = [tenantId, from, to, eventType, limit];
      const head = withSummarySource(open, bind);
      const rows = await select<{ campaign: string }>(
        `${head}SELECT "campaign" FROM "ms"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date AND "eventType" = $4
           AND "campaign" IS NOT NULL
         GROUP BY "campaign" ORDER BY sum("count") DESC, "campaign" LIMIT $5::integer`,
        bind,
      );
      return rows.map((row) => row.campaign);
    },

    async traffic(tenantId, from, to, eventType, groupBy, topCampaigns, maskDaily, open) {
      const cols = columns(groupBy, "summary");
      const campaignBind = topCampaigns === null ? null : 5;
      const select1 = cols.map((c) => expression(c, c, campaignBind)).join(", ");
      const group1 = cols.map((_, i) => String(i + 2)).join(", ");
      const outer = cols.map((c) => `"${c}"`).join(", ");
      const bind: unknown[] = [tenantId, from, to, eventType];
      if (topCampaigns !== null) bind.push([...topCampaigns]);
      const hiddenBind = bind.slice(0, 4);
      const head = withSummarySource(open, bind);
      // Visitantes unicos: el resumen guarda unicos por fila fina (un visitante que ve dos tipos de pagina esta en dos
      // filas), asi que no se pueden sumar sin mas. Por dia y grupo: (1) en `page_view` se suman solo las filas de ENTRADA
      // (`channel` no nulo: una por visita, el visitante esta en una) y (2) el MAXIMO por fila es una cota INFERIOR de los
      // unicos reales del dia. El valor mostrado es el mayor de los dos.
      // RT-12 POR DIA: con `maskDaily`, una celda-dia es visible solo si su cota inferior es >= 3, y SOLO las celdas-dia
      // visibles se suman. Ningun rango o preset puede sumar celdas chicas hasta superar el umbral ni deducir una celda
      // oculta restando dos rangos: lo oculto no entra en ninguna suma. (Las constantes se interpolan; no son datos.)
      const visibleExpr = maskDaily
        ? `(max(x."uniqueVisitors") >= ${String(MIN_UNIQUE_VISITORS_PER_CELL)})`
        : "TRUE";
      // Filas de ENTRADA = con `entries > 0` (el canal ya no basta: los eventos internos de la visita tambien lo llevan).
      const entryOnly = eventType === "page_view" ? `FILTER (WHERE x."entries" > 0)` : "";
      const rows = await select<Record<string, string | number | boolean | null>>(
        `${head}SELECT * FROM (
           SELECT ${outer},
                  (sum(c) FILTER (WHERE visible))::float8 AS "pageViews",
                  (sum(GREATEST(COALESCE(u, 0), m)) FILTER (WHERE visible))::float8 AS "uniqueVisitors",
                  (sum(m) FILTER (WHERE visible))::float8 AS "lowerBound",
                  (sum(e) FILTER (WHERE visible))::float8 AS "entries",
                  (count(*) FILTER (WHERE visible)) AS "visibleDays",
                  bool_or(bool_or(NOT visible)) OVER () AS "anyHidden"
           FROM (
             SELECT x."day", ${select1}, sum(x."count") AS c, sum(x."uniqueVisitors") ${entryOnly} AS u,
                    max(x."uniqueVisitors") AS m, sum(x."entries") AS e, ${visibleExpr} AS visible
             FROM "ms" x
             WHERE x."tenantId" = $1::uuid AND x."day" BETWEEN $2::date AND $3::date AND x."eventType" = $4
             GROUP BY x."day", ${group1}
           ) per_day
           GROUP BY ${outer}
         ) grouped
         WHERE "visibleDays" > 0
         ORDER BY "pageViews" DESC, ${outer}
         LIMIT ${String(TRAFFIC_FETCH_CAP)}`,
        bind,
      );
      // `anyHidden` se calcula sobre TODOS los grupos (aun los ocultos por completo), pero la consulta solo devuelve los
      // visibles: si no quedo ninguno no hay fila que lo diga, asi que se consulta aparte.
      let anyHidden = rows.some((row) => row.anyHidden === true);
      if (rows.length === 0 && maskDaily) {
        const hiddenHead = withSummarySource(open, hiddenBind);
        const hidden = await select<{ hidden: boolean }>(
          `${hiddenHead}SELECT EXISTS (
             SELECT 1 FROM "ms" x
             WHERE x."tenantId" = $1::uuid AND x."day" BETWEEN $2::date AND $3::date AND x."eventType" = $4
           ) AS "hidden"`,
          hiddenBind,
        );
        anyHidden = hidden[0]?.hidden === true;
      }
      return {
        anyHidden,
        rows: rows.map((row) => ({
          dimensions: Object.fromEntries(
            groupBy.map((dimension, i) => [dimension, row[cols[i]!] as string | null]),
          ),
          pageViews: Number(row.pageViews),
          uniqueVisitors: Number(row.uniqueVisitors),
          visitorsLowerBound: Number(row.lowerBound),
          entries: Number(row.entries),
        })),
      };
    },

    async leadGroups(tenantId, start, end, groupBy, topCampaigns) {
      const cols = columns(groupBy, "lead");
      const campaignBind = topCampaigns === null ? null : 4;
      const select1 = cols.map((c, i) => expression(c, `d${String(i)}`, campaignBind)).join(", ");
      const group1 = cols.map((_, i) => String(i + 1)).join(", ");
      const bind: unknown[] = [tenantId, start, end];
      if (topCampaigns !== null) bind.push([...topCampaigns]);
      const rows = await select<Record<string, string | number | null>>(
        `SELECT ${select1}, count(*)::int AS "leads", (count(*) FILTER (WHERE x."status" = 'won'))::int AS "won"
         FROM "Lead" x
         WHERE x."tenantId" = $1::uuid AND x."createdAt" >= $2::timestamptz AND x."createdAt" < $3::timestamptz
         GROUP BY ${group1}`,
        bind,
      );
      return rows.map((row) => ({
        key: JSON.stringify(cols.map((_, i) => row[`d${String(i)}`] ?? null)),
        leads: Number(row.leads),
        won: Number(row.won),
      }));
    },

    async funnel(tenantId, listingId, from, to, start, end, open) {
      const funnelBind: unknown[] = [tenantId, from, to, listingId];
      const head = withSummarySource(open, funnelBind);
      const events = await select<{ eventType: string; total: number }>(
        `${head}SELECT "eventType", sum("count")::float8 AS "total" FROM "ms"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date AND "entityId" = $4::uuid
           AND "eventType" IN ('property_view', 'whatsapp_click', 'phone_click', 'contact_click', 'property_share')
         GROUP BY "eventType"`,
        funnelBind,
      );
      const count = (type: string): number => events.find((e) => e.eventType === type)?.total ?? 0;
      const leads = await select<{ leads: number; won: number }>(
        `SELECT count(*)::int AS "leads", (count(*) FILTER (WHERE "status" = 'won'))::int AS "won" FROM "Lead"
         WHERE "tenantId" = $1::uuid AND "listingId" = $2::uuid
           AND "createdAt" >= $3::timestamptz AND "createdAt" < $4::timestamptz`,
        [tenantId, listingId, start, end],
      );
      // Visitas agendadas = no canceladas (incluye las ya realizadas); realizadas = `completed`. Por fecha de la visita.
      const visits = await select<{ scheduled: number; completed: number }>(
        `SELECT (count(*) FILTER (WHERE "status" <> 'canceled'))::int AS "scheduled",
                (count(*) FILTER (WHERE "status" = 'completed'))::int AS "completed"
         FROM "Visit"
         WHERE "tenantId" = $1::uuid AND "listingId" = $2::uuid
           AND "scheduledAt" >= $3::timestamptz AND "scheduledAt" < $4::timestamptz`,
        [tenantId, listingId, start, end],
      );
      return {
        views: count("property_view"),
        whatsappClicks: count("whatsapp_click"),
        phoneClicks: count("phone_click"),
        contactClicks: count("contact_click"),
        shares: count("property_share"),
        leads: leads[0]?.leads ?? 0,
        won: leads[0]?.won ?? 0,
        visitsScheduled: visits[0]?.scheduled ?? 0,
        visitsCompleted: visits[0]?.completed ?? 0,
      };
    },

    async leadsPerformance(tenantId, start, end) {
      const bind = [tenantId, start, end];
      const totals = await select<{ received: number; open: number; won: number; lost: number }>(
        `SELECT count(*)::int AS "received",
                (count(*) FILTER (WHERE "status" NOT IN ('won', 'lost')))::int AS "open",
                (count(*) FILTER (WHERE "status" = 'won'))::int AS "won",
                (count(*) FILTER (WHERE "status" = 'lost'))::int AS "lost"
         FROM "Lead"
         WHERE "tenantId" = $1::uuid AND "createdAt" >= $2::timestamptz AND "createdAt" < $3::timestamptz`,
        bind,
      );
      const bySource = await select<{ source: LeadSource; count: number }>(
        `SELECT "source", count(*)::int AS "count" FROM "Lead"
         WHERE "tenantId" = $1::uuid AND "createdAt" >= $2::timestamptz AND "createdAt" < $3::timestamptz
         GROUP BY "source" ORDER BY "count" DESC, "source"`,
        bind,
      );
      const t = totals[0];
      return {
        received: t?.received ?? 0,
        open: t?.open ?? 0,
        won: t?.won ?? 0,
        lost: t?.lost ?? 0,
        bySource,
      };
    },

    async firstResponse(tenantId, start, end) {
      // D3/D6: `firstResponseAt` es el primer cambio de estado. La salida `new -> lost` NO es una respuesta al contacto:
      // esos leads quedan fuera de la muestra.
      const rows = await select<{ sample: number; average: number | null; median: number | null }>(
        `SELECT count(*)::int AS "sample",
                round(avg(secs))::float8 AS "average",
                round((percentile_cont(0.5) WITHIN GROUP (ORDER BY secs))::numeric)::float8 AS "median"
         FROM (
           SELECT GREATEST(0, extract(epoch FROM l."firstResponseAt" - l."createdAt")) AS secs
           FROM "Lead" l
           WHERE l."tenantId" = $1::uuid AND l."createdAt" >= $2::timestamptz AND l."createdAt" < $3::timestamptz
             AND l."firstResponseAt" IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM "LeadActivity" a
               WHERE a."tenantId" = l."tenantId" AND a."leadId" = l."id" AND a."type" = 'status_change'
                 AND a."data"->>'from' = 'new' AND a."data"->>'to' = 'lost'
             )
         ) s`,
        [tenantId, start, end],
      );
      const r = rows[0];
      return {
        sampleSize: r?.sample ?? 0,
        averageSeconds: r?.average ?? null,
        medianSeconds: r?.median ?? null,
      };
    },

    async lostReasons(tenantId, start, end) {
      return select<{ reason: LeadLostReason; count: number }>(
        `SELECT "lostReason" AS "reason", count(*)::int AS "count" FROM "Lead"
         WHERE "tenantId" = $1::uuid AND "status" = 'lost' AND "lostReason" IS NOT NULL
           AND "createdAt" >= $2::timestamptz AND "createdAt" < $3::timestamptz
         GROUP BY "lostReason" ORDER BY "count" DESC, "lostReason"`,
        [tenantId, start, end],
      );
    },

    async unmet(tenantId, from, to, limit, offset, live, openDays, table) {
      // Un barrio fusionado (alias) cuenta bajo su destino: se resuelve al leer. Las busquedas de los dias sin marcador
      // llegan ya agregadas y resueltas con la regla del resumen (`live`) y se suman a las resumidas.
      const liveJson = JSON.stringify(live);
      const grouped = (liveBind: number, daysBind: number): string => `
        SELECT s."operation", s."propertyTypeId", s."localityId", COALESCE(n."aliasOfId", s."neighborhoodId") AS "neighborhoodId",
               s."bedroomsBucket", s."currency", s."priceMin", s."priceMax",
               sum(s."searches")::float8 AS "searches", sum(s."zeroResults")::float8 AS "zeroResults"
        FROM (
          SELECT "operation", "propertyTypeId", "localityId", "neighborhoodId", "bedroomsBucket", "currency",
                 "priceMin", "priceMax", "searches", "zeroResults"
          FROM "SearchSummary"
          WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date
            AND "day" <> ALL($${String(daysBind)}::date[])
          UNION ALL
          SELECT * FROM jsonb_to_recordset($${String(liveBind)}::jsonb) AS r(
            "operation" text, "propertyTypeId" uuid, "localityId" uuid, "neighborhoodId" uuid,
            "bedroomsBucket" text, "currency" text, "priceMin" bigint, "priceMax" bigint,
            "searches" integer, "zeroResults" integer)
        ) s
        LEFT JOIN "Neighborhood" n ON n."id" = s."neighborhoodId"
        GROUP BY s."operation", s."propertyTypeId", s."localityId", COALESCE(n."aliasOfId", s."neighborhoodId"),
                 s."bedroomsBucket", s."currency", s."priceMin", s."priceMax"
        HAVING sum(s."zeroResults") > 0`;
      const state: UnmetTableState = table ?? {
        sorts: [{ field: "zeroResults", dir: "desc" }],
        filters: {},
      };
      // Filtros por columna sobre el agrupado `g` (D40). El conteo y la pagina arman los suyos: cada uno con sus parametros.
      const tableSql = (initial: unknown[]) => {
        const { bind, param } = createBinder(initial);
        const builder = createTableSql({
          columns: UNMET_DEMAND_TABLE_COLUMNS,
          dictionary: UNMET_SQL_COLUMNS,
          param,
          bind,
          timeZone: "UTC",
        });
        return { bind, builder, conditions: builder.filters(state.filters) };
      };
      const counting = tableSql([tenantId, from, to, liveJson, [...openDays]]);
      const total = await select<{ total: number }>(
        `SELECT count(*)::int AS "total" FROM (${grouped(4, 5)}) g
         ${counting.conditions.length > 0 ? `WHERE ${counting.conditions.join(" AND ")}` : ""}`,
        counting.bind,
      );
      const paging = tableSql([tenantId, from, to, limit, offset, liveJson, [...openDays]]);
      const orderBy = paging.builder.order(state.sorts, UNMET_DEFAULT_TIEBREAK);
      const rows = await select<
        Omit<UnmetRow, "priceMin" | "priceMax"> & {
          priceMin: string | null;
          priceMax: string | null;
        }
      >(
        `SELECT g.*, pt."name" AS "propertyTypeName", loc."name" AS "localityName", nb."name" AS "neighborhoodName"
         FROM (${grouped(6, 7)}) g
         LEFT JOIN "PropertyType" pt ON pt."id" = g."propertyTypeId"
         LEFT JOIN "Locality" loc ON loc."id" = g."localityId"
         LEFT JOIN "Neighborhood" nb ON nb."id" = g."neighborhoodId"
         ${paging.conditions.length > 0 ? `WHERE ${paging.conditions.join(" AND ")}` : ""}
         ORDER BY ${orderBy}
         LIMIT $4::integer OFFSET $5::integer`,
        paging.bind,
      );
      return {
        total: total[0]?.total ?? 0,
        rows: rows.map((row) => ({
          ...row,
          priceMin: row.priceMin === null ? null : Number(row.priceMin),
          priceMax: row.priceMax === null ? null : Number(row.priceMax),
        })),
      };
    },

    async rejections(tenantId, from, to) {
      return select<{ day: DayKey; reason: string; count: number }>(
        `SELECT "day"::text AS "day", "reason", "count" FROM "MetricRejection"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date AND "count" > 0
         ORDER BY "day", "reason"`,
        [tenantId, from, to],
      );
    },
  };
}
