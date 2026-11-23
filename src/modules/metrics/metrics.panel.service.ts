import {
  METRICS_FEATURES,
  MAX_LISTING_CAMPAIGN_ROWS,
  MAX_TOP_LISTINGS,
  METRIC_REJECTION_REASONS,
  UNMET_DEMAND_BASE_LIMIT,
  addDays,
  buildSourceSeries,
  isGeoCrossed,
  metricSourceOf,
  metricsAccess,
  maskSmallCells,
  type DayKey,
  type FeatureKey,
  type MetricDimension,
  type MetricRejectionsDto,
  type MetricsAccess,
  type MetricsGranularity,
  type MetricsLeadsDto,
  type MetricsListingDto,
  type MetricsListingFunnelDto,
  type MetricsOverviewDto,
  type MetricsRange,
  type MetricsRangeDto,
  type MetricsRangeQuery,
  type MetricsSeriesPoint,
  type MetricsSourceSeries,
  type MetricsTrafficDto,
  type MetricsTrafficQuery,
  type UnmetDemandDto,
  type UnmetDemandQuery,
} from "@smartprop/shared";
import { ListingModel } from "../../db/models/listing.model.js";
import {
  MAX_TRAFFIC_CAMPAIGNS,
  type MetricQueryRepository,
  type SourceDayRow,
  type TrafficGroupRow,
} from "../../db/repositories/metric-query.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { notFound } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import type { FeatureGate } from "../../shared/middlewares/validateSubscription.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import { loadTenantInfo } from "../listing/listing.loaders.js";
import { daysOnMarket } from "../listing/listing.days.js";
import type { MetricSummaryService } from "./metrics.summary.service.js";
import type { OpenWindowsResolver } from "./metrics.open-windows.js";
import { zonedDayStart } from "./metrics.time.js";

/**
 * Consultas del panel de metricas (P1, P6; D3, D5, D10, RT-12; M6-03). Todo corre en la transaccion del request, ya bajo
 * `app.tenant_id`: el tenant sale del contexto (nunca del request) y un recurso de otro tenant es 404. Devuelve AGREGADOS
 * con los DTOs de `packages/shared`: sin datos personales ni el hash diario del visitante.
 *
 * Los dias se cortan en `Tenant.timezone`. TIEMPO REAL (D3: el crudo "sirve para el hoy en vivo"): los dias del rango que
 * todavia no tienen marcador de resumen (el dia en curso y, hasta que corre el cron de las 03:00 locales, el de ayer) se
 * agregan en vivo del crudo con LA MISMA regla del resumen nocturno (`metric-aggregate.sql.ts`, `liveSearchSummary`) y
 * se combinan con los dias ya resumidos. Un evento ingerido aparece en la respuesta siguiente, y al resumirse el dia el
 * numero no cambia (MET-06). Los leads, las visitas y los motivos de rechazo siempre se leyeron en vivo de sus tablas.
 * Los textos que vienen del visitante (campania) los escapa el panel.
 */

export interface MetricsPanelDeps {
  repository: MetricQueryRepository;
  clock: Clock;
  /** Planes del tenant (`metrics.segmented`, `metrics.funnel`, `search.unmet.full`). Falla cerrado hasta M8. */
  gate: FeatureGate;
  /** Agregacion en vivo de las busquedas de los dias sin resumir: la MISMA del resumen nocturno. */
  summary: Pick<MetricSummaryService, "liveSearchSummary">;
  /** Dias del rango sin resumir que se agregan en vivo (con tope). */
  openWindows: OpenWindowsResolver;
}

const KEYS: Record<keyof MetricsAccess, FeatureKey> = {
  segmented: METRICS_FEATURES.traffic,
  funnel: METRICS_FEATURES.funnel,
  unmetFull: METRICS_FEATURES.unmetFull,
};

const REJECTION_REASONS: ReadonlySet<string> = new Set(METRIC_REJECTION_REASONS);

/** Primer dia del periodo: el propio dia, el lunes de su semana (D3: semana desde lunes) o el dia 1 de su mes. */
export function periodStart(day: DayKey, granularity: MetricsGranularity): DayKey {
  if (granularity === "day") return day;
  if (granularity === "month") return `${day.slice(0, 8)}01`;
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = domingo
  return addDays(day, -((weekday + 6) % 7));
}

function nextPeriod(start: DayKey, granularity: MetricsGranularity): DayKey {
  if (granularity === "day") return addDays(start, 1);
  if (granularity === "week") return addDays(start, 7);
  const year = Number(start.slice(0, 4));
  const month = Number(start.slice(5, 7));
  return month === 12
    ? `${String(year + 1)}-01-01`
    : `${String(year)}-${String(month + 1).padStart(2, "0")}-01`;
}

/** Periodos de la serie, de `from` a `to`, sin huecos (un periodo sin datos vale 0). */
export function periodsOf(from: DayKey, to: DayKey, granularity: MetricsGranularity): DayKey[] {
  const periods: DayKey[] = [];
  for (
    let period = periodStart(from, granularity);
    period <= to;
    period = nextPeriod(period, granularity)
  ) {
    periods.push(period);
  }
  return periods;
}

/**
 * D39: barras apiladas por origen. Agrupa las filas diarias `(dia, canal, plataforma, conteo)` en los periodos de la
 * serie (`periodsOf`: dia, semana desde lunes o mes del calendario del tenant) y clasifica cada una con `metricSourceOf`;
 * `buildSourceSeries` de shared aplica el tope de series ("Otras") y deja el mismo conjunto en todas las barras.
 */
export function sourceSeriesOf(
  rows: readonly SourceDayRow[],
  from: DayKey,
  to: DayKey,
  granularity: MetricsGranularity,
): MetricsSourceSeries {
  return buildSourceSeries(
    periodsOf(from, to, granularity),
    rows.map((row) => ({
      period: periodStart(row.day, granularity),
      source: metricSourceOf(row.channel, row.platform),
      count: row.count,
    })),
  );
}

/** Tope del desglose por campania: las de mas vistas, y la fila "sin campania" (`null`) nunca queda afuera. */
export function capCampaigns<T extends { campaign: string | null }>(rows: readonly T[]): T[] {
  const top = rows.slice(0, MAX_LISTING_CAMPAIGN_ROWS);
  const none = rows.find((row) => row.campaign === null);
  if (none && !top.includes(none)) top[MAX_LISTING_CAMPAIGN_ROWS - 1] = none;
  return top;
}

export function createMetricsPanelService(deps: MetricsPanelDeps) {
  const { repository, clock, gate, summary, openWindows } = deps;

  async function accessFor(session: SessionLocals): Promise<MetricsAccess> {
    const enabled: FeatureKey[] = [];
    for (const key of Object.values(KEYS)) {
      const on = await gate.isEnabled({
        tenantId: requireTenantId(),
        tenantStatus: session.tenantStatus,
        feature: key,
      });
      if (on) enabled.push(key);
    }
    return metricsAccess(enabled);
  }

  /** Ventana UTC `[inicio, fin)` de un rango de dias del calendario del tenant. */
  const windowOf = (range: MetricsRange, timezone: string): { start: Date; end: Date } => ({
    start: zonedDayStart(range.from, timezone),
    end: zonedDayStart(addDays(range.to, 1), timezone),
  });

  const rangeDto = (
    range: MetricsRange,
    timezone: string,
    granularity: MetricsGranularity = "day",
    /** Hay dias sin resumir mas viejos que el tope del calculo en vivo (sus numeros pueden estar incompletos). */
    hasPendingDays = false,
  ): MetricsRangeDto => ({
    from: range.from,
    to: range.to,
    granularity,
    timezone,
    ...(hasPendingDays ? { hasPendingDays: true } : {}),
  });

  return {
    /** Fuente unica de los accesos por plan (la usa tambien el panel para dibujar los bloqueos). */
    accessFor,

    /** `GET /metrics/overview`: visitas, serie, intencion de contacto, blog y mas vistas. Todos los planes. */
    async overview(session: SessionLocals, query: MetricsRangeQuery): Promise<MetricsOverviewDto> {
      const tenantId = requireTenantId();
      const { timezone } = await loadTenantInfo();
      const window = windowOf(query, timezone);
      const live = await openWindows(tenantId, query, timezone);
      const open = live.windows;
      const [views, visitors, leads, intent, top, access, byPage] = await Promise.all([
        repository.dailyViews(tenantId, query.from, query.to, open),
        repository.dailyVisitors(tenantId, query.from, query.to, open),
        repository.leadsPerDay(tenantId, timezone, window.start, window.end),
        repository.eventCounts(
          tenantId,
          query.from,
          query.to,
          [
            "whatsapp_click",
            "phone_click",
            "contact_click",
            "lead_submit",
            "post_view",
            "post_share",
          ],
          open,
        ),
        repository.topListings(tenantId, query.from, query.to, MAX_TOP_LISTINGS, open),
        accessFor(session),
        repository.pageViewsByPage(tenantId, query.from, query.to, open),
      ]);
      const titles = await repository.listingTitles(
        tenantId,
        top.map((item) => item.listingId),
      );
      // D39 (expand): barras apiladas por origen, solo con `metrics.segmented`. Sin el plan el campo se OMITE (no es cero).
      const seriesBySource = access.segmented
        ? sourceSeriesOf(
            await repository.visitsBySource(tenantId, query.from, query.to, open),
            query.from,
            query.to,
            query.granularity,
          )
        : undefined;

      const series = new Map<DayKey, MetricsSeriesPoint>(
        periodsOf(query.from, query.to, query.granularity).map((period) => [
          period,
          { period, visits: 0, pageViews: 0, uniqueVisitors: 0, leads: 0 },
        ]),
      );
      type SeriesField = "visits" | "pageViews" | "uniqueVisitors" | "leads";
      const add = (day: DayKey, field: SeriesField, n: number) => {
        const point = series.get(periodStart(day, query.granularity));
        if (point) point[field] = (point[field] ?? 0) + n;
      };
      for (const row of views) {
        add(row.day, "pageViews", row.pageViews);
        add(row.day, "visits", row.visits);
      }
      for (const row of visitors) add(row.day, "uniqueVisitors", row.uniqueVisitors);
      for (const row of leads) add(row.day, "leads", row.leads);
      const points = [...series.values()];
      const sum = (field: SeriesField): number =>
        points.reduce((total, point) => total + (point[field] ?? 0), 0);
      const count = (type: string): number => intent.get(type) ?? 0;

      return {
        range: rangeDto(query, timezone, query.granularity, live.truncated),
        totals: {
          // D33: "Visitas" = entradas al sitio; "Paginas vistas" = todos los `page_view`.
          visits: sum("visits"),
          pageViews: sum("pageViews"),
          uniqueVisitors: sum("uniqueVisitors"),
          leads: sum("leads"),
        },
        series: points,
        ...(seriesBySource ? { seriesBySource } : {}),
        contactIntent: {
          whatsappClicks: count("whatsapp_click"),
          phoneClicks: count("phone_click"),
          contactClicks: count("contact_click"),
          leadSubmits: count("lead_submit"),
        },
        blog: { postViews: count("post_view"), postShares: count("post_share") },
        topListings: top.map((item) => ({
          listingId: item.listingId,
          title: titles.get(item.listingId) ?? null,
          views: item.views,
        })),
        pageViewsByPage: byPage.map((row) => ({
          pageType: row.pageType,
          pageViews: row.pageViews,
          uniqueVisitors: row.uniqueVisitors,
        })),
        access,
      };
    },

    /**
     * `GET /metrics/listings/:id` (D34, ficha de la propiedad): apariciones en resultados, vistas del detalle, unicos,
     * consultas y desglose por canal y campania. En tiempo real como el resto; mismo acceso (todos los roles, D10).
     * 404 si la publicacion no es del tenant. RT-12 no aplica: el desglose no cruza geografia.
     */
    async listingMetrics(
      session: SessionLocals,
      listingId: string,
      query: MetricsRangeQuery,
    ): Promise<MetricsListingDto> {
      const tenantId = requireTenantId();
      const listing = await ListingModel.findOne({ where: { id: listingId, tenantId } });
      if (!listing) throw notFound();
      const { timezone } = await loadTenantInfo();
      const window = windowOf(query, timezone);
      const live = await openWindows(tenantId, query, timezone);
      const counts = await repository.listingMetrics(
        tenantId,
        listingId,
        query.from,
        query.to,
        window.start,
        window.end,
        live.windows,
      );
      // D39 (expand): vistas del detalle por origen, solo con `metrics.segmented` (si no, se omite).
      const detailViewsSeriesBySource = (await accessFor(session)).segmented
        ? sourceSeriesOf(
            await repository.detailViewsBySource(
              tenantId,
              listingId,
              query.from,
              query.to,
              live.windows,
            ),
            query.from,
            query.to,
            query.granularity,
          )
        : undefined;
      return {
        range: rangeDto(query, timezone, query.granularity, live.truncated),
        listingId,
        searchImpressions: counts.searchImpressions,
        detailViews: counts.detailViews,
        uniqueVisitors: counts.uniqueVisitors,
        leads: counts.leads,
        byChannel: counts.byChannel,
        // Las de mas vistas hasta el tope del contrato; "sin campania" (`null`) siempre entra.
        byCampaign: capCampaigns(counts.byCampaign),
        ...(detailViewsSeriesBySource ? { detailViewsSeriesBySource } : {}),
      };
    },

    /**
     * `GET /metrics/traffic` (`metrics.segmented`, exigido por la ruta): visitas por 1 a 3 dimensiones. Con `section` se
     * cuentan las vistas de bloque (`section_view`); si no, las paginas vistas. RT-12: si cruza geografia con otra
     * dimension, el corte es POR CELDA Y POR DIA en SQL (cota inferior de unicos < 3 -> la celda-dia no se suma), antes de
     * sumar los dias: ningun rango o preset deja deducir una celda por diferencia. Riesgo residual documentado en el README. Las campanias se topean (`MAX_TRAFFIC_CAMPAIGNS`).
     */
    async traffic(query: MetricsTrafficQuery): Promise<MetricsTrafficDto> {
      const tenantId = requireTenantId();
      const { timezone } = await loadTenantInfo();
      const live = await openWindows(tenantId, query, timezone);
      const open = live.windows;
      const eventType = query.groupBy.includes("section") ? "section_view" : "page_view";
      const top = query.groupBy.includes("campaign")
        ? await repository.topCampaigns(
            tenantId,
            query.from,
            query.to,
            eventType,
            MAX_TRAFFIC_CAMPAIGNS,
            open,
          )
        : null;
      const found = await repository.traffic(
        tenantId,
        query.from,
        query.to,
        eventType,
        query.groupBy,
        top,
        isGeoCrossed(query.groupBy),
        open,
      );
      // Red de seguridad: `maskSmallCells` de shared sobre lo que dejo pasar el corte por dia (que ya suma solo celdas-dia
      // de 3 o mas visitantes, asi que aca no deberia quitar nada).
      const masked = maskSmallCells(
        found.rows.map((row) => ({ row, uniqueVisitors: row.visitorsLowerBound })),
        query.groupBy,
      );
      const visible: TrafficGroupRow[] = masked.rows.map((item) => item.row).slice(0, query.limit);

      // Leads y ganados: solo si TODAS las dimensiones son de las que el lead conoce.
      const LEAD_DIMENSIONS: readonly MetricDimension[] = [
        "channel",
        "platform",
        "campaign",
        "pageType",
        "locale",
      ];
      const leadable = query.groupBy.every((dimension) => LEAD_DIMENSIONS.includes(dimension));
      const window = windowOf(query, timezone);
      const leadCounts = leadable
        ? new Map(
            (
              await repository.leadGroups(tenantId, window.start, window.end, query.groupBy, top)
            ).map((group) => [group.key, group]),
          )
        : null;

      const anyHidden = found.anyHidden || masked.hiddenCells > 0;
      return {
        range: rangeDto(query, timezone, "day", live.truncated),
        groupBy: query.groupBy,
        rows: visible.map((row) => {
          const lead = leadCounts?.get(
            JSON.stringify(query.groupBy.map((d) => row.dimensions[d] ?? null)),
          );
          return {
            dimensions: row.dimensions,
            pageViews: row.pageViews,
            uniqueVisitors: row.uniqueVisitors,
            entries: row.entries,
            leads: leadCounts ? (lead?.leads ?? 0) : null,
            won: leadCounts ? (lead?.won ?? 0) : null,
          };
        }),
        // NUNCA el conteo exacto: saberlo (y restarlo entre consultas) ayudaria a ubicar las celdas ocultas. `hasHiddenCells`
        // es el campo del contrato; `hiddenCells` (deprecado, 0 o 1) se sigue emitiendo durante la transicion (expand/contract, D4).
        hasHiddenCells: anyHidden,
        hiddenCells: anyHidden ? 1 : 0,
      };
    },

    /** `GET /metrics/listings/:id/funnel` (`metrics.funnel`, exigido por la ruta). 404 si la publicacion no es del tenant. */
    async listingFunnel(listingId: string, query: MetricsRange): Promise<MetricsListingFunnelDto> {
      const tenantId = requireTenantId();
      const listing = await ListingModel.findOne({ where: { id: listingId, tenantId } });
      if (!listing) throw notFound();
      const { timezone } = await loadTenantInfo();
      const window = windowOf(query, timezone);
      const live = await openWindows(tenantId, query, timezone);
      const counts = await repository.funnel(
        tenantId,
        listingId,
        query.from,
        query.to,
        window.start,
        window.end,
        live.windows,
      );
      return {
        range: rangeDto(query, timezone, "day", live.truncated),
        listingId,
        views: counts.views,
        interactions: {
          whatsappClicks: counts.whatsappClicks,
          phoneClicks: counts.phoneClicks,
          contactClicks: counts.contactClicks,
          shares: counts.shares,
          total: counts.whatsappClicks + counts.phoneClicks + counts.contactClicks + counts.shares,
        },
        leads: counts.leads,
        visitsScheduled: counts.visitsScheduled,
        visitsCompleted: counts.visitsCompleted,
        won: counts.won,
        daysOnMarket: daysOnMarket(listing.publishedAt, listing.closedAt, clock.now(), timezone),
      };
    },

    /**
     * `GET /metrics/leads`: rendimiento de los leads. Sin `metrics.funnel`, el tiempo de primera respuesta (que excluye
     * las salidas `new -> lost`) y los motivos de perdida van en `null`.
     */
    async leads(session: SessionLocals, query: MetricsRangeQuery): Promise<MetricsLeadsDto> {
      const tenantId = requireTenantId();
      const { timezone } = await loadTenantInfo();
      const window = windowOf(query, timezone);
      const access = await accessFor(session);
      const performance = await repository.leadsPerformance(tenantId, window.start, window.end);
      const firstResponse = access.funnel
        ? await repository.firstResponse(tenantId, window.start, window.end)
        : null;
      const lostReasons = access.funnel
        ? await repository.lostReasons(tenantId, window.start, window.end)
        : null;
      return {
        range: rangeDto(query, timezone, query.granularity),
        totals: {
          received: performance.received,
          open: performance.open,
          won: performance.won,
          lost: performance.lost,
        },
        bySource: performance.bySource,
        firstResponse,
        lostReasons,
        access,
      };
    },

    /**
     * `GET /metrics/searches/unmet`: lo que buscan y no hay (busquedas con 0 resultados por combinacion en rangos), de mayor
     * a menor. Sin `search.unmet.full` solo el top (`UNMET_DEMAND_BASE_LIMIT`), sin paginas.
     */
    async unmet(session: SessionLocals, query: UnmetDemandQuery): Promise<UnmetDemandDto> {
      const tenantId = requireTenantId();
      const { timezone } = await loadTenantInfo();
      const access = await accessFor(session);
      const limited = !access.unmetFull;
      const pageSize = limited ? UNMET_DEMAND_BASE_LIMIT : query.pageSize;
      const page = limited ? 1 : query.page;
      const live = await openWindows(tenantId, query, timezone);
      const open = live.windows;
      const { rows, total } = await repository.unmet(
        tenantId,
        query.from,
        query.to,
        pageSize,
        (page - 1) * pageSize,
        open.length === 0 ? [] : await summary.liveSearchSummary(tenantId, open),
        open.map((window) => window.day),
        // D40: orden y filtros por columna solo con `search.unmet.full`; sin el plan completo rige el top por defecto.
        limited ? undefined : { sorts: query.sorts, filters: query.filters },
      );
      return {
        range: rangeDto(query, timezone, "day", live.truncated),
        items: rows.map((row) => ({
          operation: row.operation,
          propertyType:
            row.propertyTypeId && row.propertyTypeName
              ? { id: row.propertyTypeId, name: row.propertyTypeName }
              : null,
          location:
            row.neighborhoodId && row.neighborhoodName
              ? {
                  id: row.neighborhoodId,
                  name: row.neighborhoodName,
                  kind: "neighborhood" as const,
                }
              : row.localityId && row.localityName
                ? { id: row.localityId, name: row.localityName, kind: "locality" as const }
                : null,
          bedrooms: row.bedroomsBucket,
          price:
            row.currency !== null && row.priceMin !== null
              ? { currency: row.currency, min: row.priceMin, max: row.priceMax }
              : null,
          searches: row.searches,
          zeroResults: row.zeroResults,
        })),
        total,
        page,
        pageSize,
        isLimited: limited,
        limit: limited ? UNMET_DEMAND_BASE_LIMIT : null,
      };
    },

    /**
     * `GET /metrics/rejections`: eventos descartados por motivo y dia UTC (calibrar los filtros anti-bots). Solo los
     * motivos del contrato compartido; los del formulario de leads se cuentan pero no se exponen hasta que `shared` los
     * incorpore (PEDIDO para contracts).
     */
    async rejections(query: MetricsRange): Promise<MetricRejectionsDto> {
      const rows = await repository.rejections(requireTenantId(), query.from, query.to);
      return {
        from: query.from,
        to: query.to,
        rows: rows
          .filter((row) => REJECTION_REASONS.has(row.reason))
          .map((row) => ({
            day: row.day,
            reason: row.reason as MetricRejectionsDto["rows"][number]["reason"],
            count: row.count,
          })),
      };
    },
  };
}

export type MetricsPanelService = ReturnType<typeof createMetricsPanelService>;
