import { addDays, toDayKey, utcDayKey, type DayKey } from "@smartprop/shared";
import type {
  DayMarker,
  MetricSummaryRepository,
  RawSearchGroup,
  SearchSummaryUpsert,
} from "../../db/repositories/metric-summary.repository.js";
import { assignPublicLocalitySlugs } from "../public-site/locality-slugs.js";
import { bedroomsBucket, priceBucket } from "./metrics.buckets.js";
import {
  lastDueDay,
  pendingDays,
  rawRetentionCutoffDay,
  summaryWindow,
  RAW_RETENTION_DAYS,
} from "./metrics.time.js";

/**
 * Resumen nocturno de UN tenant (L06, D3, M6-03). Corre en la transaccion del contexto de ese tenant (el job la abre).
 *
 * Por cada dia vencido (pasaron las 03:00 locales del dia siguiente) y todavia sin marcador:
 *   1. `MetricSummary`: agrega el crudo de la ventana del dia por todas las dimensiones (`UPSERT` idempotente).
 *      La atribucion (canal, plataforma, campana) ya la clasifico la ingesta con `classifyTraffic` y vive en el evento
 *      de entrada; el resumen la agrupa tal cual (no se vuelve a clasificar).
 *   2. `SearchSummary`: agrega las busquedas por combinacion en rangos (dormitorios, precio) resolviendo los slugs
 *      del sitio a ids del catalogo, y las busquedas que dieron 0 resultados.
 *   3. Marca el dia (`MetricSummaryDay`) con su ventana UTC: es lo unico que autoriza a borrar el crudo despues.
 * Un dia ya marcado NO se vuelve a calcular (idempotente: re-correr el job no cambia nada); `recomputeDay` lo
 * recalcula a pedido mientras el crudo exista. Con el cron caido varios dias, la proxima corrida alcanza los atrasados
 * en orden (hasta `maxDaysPerRun`).
 *
 * L06 tambien menciona recalcular contadores de `Listing` y el dataset `market.*` (D13): `Listing` no tiene esos
 * contadores todavia y D13 esta fuera del MVP-A, asi que no se hacen aca.
 */

export interface MetricSummaryServiceDeps {
  repository: MetricSummaryRepository;
  /** Tope de dias por tenant y corrida (acota el trabajo de un atraso largo). */
  maxDaysPerRun?: number;
}

export const DEFAULT_MAX_DAYS_PER_RUN = 45;

export interface TenantSummaryResult {
  /** Dias resumidos en esta corrida. */
  days: DayKey[];
  /** Busquedas cuyos slugs no se pudieron resolver a ids (no entran al resumen; solo se cuentan). */
  unresolvedSearches: number;
  /** Dias vencidos que estaban SIN resumir al empezar la corrida (el cron llevaba atraso); 0 con el cron al dia. */
  backlogDays: number;
}

export function createMetricSummaryService(deps: MetricSummaryServiceDeps) {
  const { repository } = deps;
  const maxDays = deps.maxDaysPerRun ?? DEFAULT_MAX_DAYS_PER_RUN;

  /** Agrega la ventana de un dia (eventos y busquedas) y deja su marcador. Devuelve las busquedas sin resolver. */
  async function summarizeWindow(tenantId: string, window: DayMarker): Promise<number> {
    await repository.upsertEventSummary(tenantId, window);
    const { rows, unresolved } = await resolveSearches(
      tenantId,
      await repository.searchGroups(tenantId, [window]),
    );
    await repository.upsertSearchSummary(tenantId, window.day, rows);
    await repository.saveMarker(tenantId, window, await repository.dayTotals(tenantId, window));
    return unresolved;
  }

  /** Slug de catalogo -> id, con el MISMO criterio de slugs publicos que el sitio (localidades activas del tenant). */
  async function resolveSearches(
    tenantId: string,
    groups: readonly RawSearchGroup[],
  ): Promise<{ rows: SearchSummaryUpsert[]; unresolved: number }> {
    if (groups.length === 0) return { rows: [], unresolved: 0 };
    const unique = (values: Array<string | null>): string[] => [
      ...new Set(values.filter((v): v is string => v !== null)),
    ];
    const types = await repository.propertyTypeIds(unique(groups.map((g) => g.propertyType)));

    const localitySlugs = unique(groups.map((g) => g.locality));
    const localityIds = new Map<string, string>();
    if (localitySlugs.length > 0) {
      // 1) Slug PUBLICO del tenant (unico entre sus localidades activas): el que muestra el sitio.
      const active = await repository.activeLocalities(tenantId);
      const publicSlugs = assignPublicLocalitySlugs(active);
      for (const locality of active) {
        const slug = publicSlugs.get(locality.localityId);
        if (slug !== undefined) localityIds.set(slug, locality.localityId);
      }
      // 2) Una localidad que dejo de tener publicaciones: vale el slug del catalogo solo si es inequivoco.
      const missing = localitySlugs.filter((slug) => !localityIds.has(slug));
      for (const [slug, ids] of await repository.catalogLocalityIds(missing)) {
        if (ids.length === 1) localityIds.set(slug, ids[0]!);
      }
    }
    const neighborhoods = await repository.neighborhoodIds(
      unique([...localityIds.values()]),
      unique(groups.map((g) => g.neighborhood)),
    );

    const merged = new Map<string, SearchSummaryUpsert>();
    let unresolved = 0;
    for (const group of groups) {
      const propertyTypeId = group.propertyType === null ? null : types.get(group.propertyType);
      const localityId = group.locality === null ? null : localityIds.get(group.locality);
      const neighborhoodId =
        group.neighborhood === null || localityId === null || localityId === undefined
          ? null
          : neighborhoods.get(`${localityId}|${group.neighborhood}`);
      if (
        propertyTypeId === undefined ||
        localityId === undefined ||
        neighborhoodId === undefined ||
        // Un barrio sin su localidad no se puede ubicar.
        (group.neighborhood !== null && localityId === null)
      ) {
        unresolved += group.searches;
        continue;
      }
      const price = priceBucket(group);
      const row: SearchSummaryUpsert = {
        operation: group.operation,
        propertyTypeId,
        localityId,
        neighborhoodId,
        bedroomsBucket: bedroomsBucket(group.bedrooms),
        currency: price?.currency ?? null,
        priceMin: price?.min ?? null,
        priceMax: price?.max ?? null,
        searches: group.searches,
        zeroResults: group.zeroResults,
      };
      const key = JSON.stringify([
        row.operation,
        row.propertyTypeId,
        row.localityId,
        row.neighborhoodId,
        row.bedroomsBucket,
        row.currency,
        row.priceMin,
        row.priceMax,
      ]);
      const previous = merged.get(key);
      merged.set(
        key,
        previous
          ? {
              ...previous,
              searches: previous.searches + row.searches,
              zeroResults: previous.zeroResults + row.zeroResults,
            }
          : row,
      );
    }
    return { rows: [...merged.values()], unresolved };
  }

  return {
    /**
     * Busquedas de dias que todavia NO tienen marcador, agregadas en vivo con la MISMA regla del resumen (agrupar los
     * filtros crudos, resolver slugs a ids, rangos de dormitorios y precio; lo que no se resuelve se descarta igual).
     * Las usa el panel para la demanda insatisfecha del dia en curso; no escribe nada.
     */
    async liveSearchSummary(
      tenantId: string,
      windows: readonly DayMarker[],
    ): Promise<SearchSummaryUpsert[]> {
      // UNA consulta con las ventanas de todos los dias abiertos (no una por ventana).
      const groups = await repository.searchGroups(tenantId, windows);
      return (await resolveSearches(tenantId, groups)).rows;
    },

    /** Resume los dias vencidos y pendientes del tenant (uno tras otro, contiguos). */
    async summarizeTenant(
      tenantId: string,
      timezone: string,
      now: Date,
    ): Promise<TenantSummaryResult> {
      const last = await repository.lastMarker(tenantId);
      const dueThrough = lastDueDay(now, timezone);
      let after: DayKey;
      if (last) {
        after = last.day;
      } else {
        const earliest = await repository.earliestEvent(tenantId);
        // Sin eventos no hay nada que resumir (ni que borrar).
        if (!earliest) return { days: [], unresolvedSearches: 0, backlogDays: 0 };
        after = addDays(toDayKey(earliest, timezone), -1);
      }
      const result: TenantSummaryResult = {
        days: [],
        unresolvedSearches: 0,
        backlogDays: pendingDays(after, dueThrough, Number.MAX_SAFE_INTEGER).length,
      };
      let previousEnd = last?.windowEnd ?? null;
      for (const day of pendingDays(after, dueThrough, maxDays)) {
        const window = summaryWindow(day, timezone, previousEnd);
        result.unresolvedSearches += await summarizeWindow(tenantId, window);
        result.days.push(day);
        previousEnd = window.windowEnd;
      }
      return result;
    },

    /**
     * Recalcula un dia YA resumido con su misma ventana (MET-06: da el mismo resultado). Solo mientras el crudo del dia
     * exista completo: pasado el plazo de retencion el crudo pudo borrarse parcialmente y recalcular PISARIA el resumen
     * permanente con cifras menores; en ese caso se rechaza.
     */
    async recomputeDay(tenantId: string, day: DayKey, now: Date): Promise<void> {
      const marker = await repository.marker(tenantId, day);
      if (!marker) throw new Error("El dia todavia no fue resumido");
      if (utcDayKey(marker.windowStart) < addDays(rawRetentionCutoffDay(now), 1)) {
        throw new Error(
          `El crudo de mas de ${String(RAW_RETENTION_DAYS)} dias puede haberse borrado: no se recalcula`,
        );
      }
      await summarizeWindow(tenantId, marker);
    },

    /** Borra el crudo de mas de 30 dias (dia UTC) que un dia ya resumido cubre; lo demas queda (MET-07). */
    async retainRaw(tenantId: string, now: Date): Promise<{ events: number; searches: number }> {
      return repository.deleteSummarizedRaw(tenantId, rawRetentionCutoffDay(now));
    },
  };
}

export type MetricSummaryService = ReturnType<typeof createMetricSummaryService>;
