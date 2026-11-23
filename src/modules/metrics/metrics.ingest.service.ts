import { createHash } from "node:crypto";
import {
  BeaconEventSchema,
  IngestContextSchema,
  MAX_EVENTS_PER_BATCH,
  PublicSearchEventSchema,
  classifyTraffic,
  toDayKey,
  utcDayKey,
  type BeaconEvent,
  type DayKey,
  type IngestContext,
  type MetricRejectionReason,
  type PublicSearchEvent,
  type TrafficSignals,
} from "@smartprop/shared";
import { isbot } from "isbot";
import { z } from "zod";
import type {
  MetricEventInsert,
  MetricIngestRepository,
  RecentVisitorEvent,
  RejectionCounts,
} from "../../db/repositories/metric-ingest.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { deviceFromUserAgent } from "./metrics.device.js";
import {
  MAX_SEARCH_IMPRESSIONS_PER_BATCH,
  MAX_SEARCH_IMPRESSIONS_PER_VISITOR_PER_MINUTE,
  VISITOR_RATE_WINDOW_MS,
  type MetricsConfig,
} from "./metrics.config.js";
import { isSpamReferrerHost } from "./metrics.spam-referrers.js";
import { visitorDayHash, type DailySaltProvider } from "./metrics.visitor.js";

/**
 * Ingesta de metricas (L05, D3). Recibe lo que el servidor del sitio ya firmo; el `tenantId` lo fija el
 * CONTEXTO del request (la firma), nunca el cuerpo: el servicio ni siquiera lo recibe del cuerpo.
 *
 * Capas anti-bots que corren en la API, en el orden de L05 (las capas 1, 2 y 5 son del navegador y del
 * servidor del sitio y no llegan hasta aca):
 *   Zod  -> `invalid_payload`
 *   3    -> `bot_user_agent`        (`isbot`)
 *   6    -> `spam_referrer`         (lista de dominios)
 *   hash diario del visitante (IP + UA + tenant + sal; la IP se descarta)
 *   4    -> `visitor_rate_exceeded` (mas de N eventos/minuto del visitante)
 *   canal / plataforma / campania   (solo en el evento de ENTRADA, el que trae `signals`)
 *   dedup -> `duplicate`            (mismo visitante + tipo + entidad en ~10 s)
 * Cada evento descartado suma 1 a `MetricRejection` (tenant, dia UTC, motivo). El resultado visible para el
 * sitio es siempre el mismo (204): un bot no aprende que filtro lo paro. Mejor esfuerzo, sin reintentos.
 *
 * Privacidad: la IP y el user-agent viven solo en variables locales de la llamada; no se guardan, no se
 * loguean y no se pasan al repositorio (que ni los conoce).
 */

export interface IngestOutcome {
  accepted: number;
  rejected: RejectionCounts;
}

export interface MetricsIngestDeps {
  repository: MetricIngestRepository;
  clock: Clock;
  salts: DailySaltProvider;
  config: MetricsConfig;
}

/** Sobre del lote: se valida aparte de cada evento para descartar solo los eventos malos (no todo el lote). */
const BatchEnvelopeSchema = z.strictObject({
  events: z.array(z.unknown()).min(1).max(MAX_EVENTS_PER_BATCH),
  context: IngestContextSchema,
});

/**
 * Refuerzo del lado de la API para el texto libre que viene del navegador (`utm_*`): el schema de `shared` solo
 * descarta caracteres de control. Un valor que no sea texto inocuo se IGNORA (no se descarta el evento: un
 * `utm_campaign` con acento es trafico legitimo) y queda como si no hubiera venido. PEDIDO para contracts:
 * llevar esta misma regex a `UtmParamsSchema`. M6-03 debe renderizar `campaign` con escape y topear la cardinalidad.
 */
export const SAFE_UTM_VALUE = /^[A-Za-z0-9_.~ -]{1,100}$/;
/** Slug de catalogo de una busqueda (se guarda tal cual en `SearchEvent`). */
export const SEARCH_SLUG = /^[a-z0-9-]+$/;

export function sanitizeSignals(signals: TrafficSignals): TrafficSignals {
  if (signals.utm === undefined) return signals;
  const utm = Object.fromEntries(
    Object.entries(signals.utm).filter(([, value]) => SAFE_UTM_VALUE.test(value)),
  );
  return { ...signals, utm };
}

function addRejection(counts: RejectionCounts, reason: MetricRejectionReason, n = 1): void {
  if (n > 0) counts[reason] = (counts[reason] ?? 0) + n;
}

/** Clave de deduplicacion: tipo + la entidad a la que se refiere (pagina, bloque, publicacion o nota). */
function dedupKey(e: {
  eventType: string;
  pageType: string | null;
  section: string | null;
  listingId: string | null;
  postId: string | null;
}): string {
  return [e.eventType, e.pageType ?? "", e.section ?? "", e.listingId ?? "", e.postId ?? ""].join(
    "|",
  );
}

/** Hash de los filtros de una busqueda (sin la cantidad de resultados): solo para deduplicar. */
export function searchFiltersKey(search: PublicSearchEvent): string {
  const { resultCount: _resultCount, ...filters } = search;
  const ordered = Object.keys(filters)
    .sort()
    .map((key) => [key, (filters as Record<string, unknown>)[key]]);
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
}

export function createMetricsIngestService(deps: MetricsIngestDeps) {
  const { repository, clock, salts, config } = deps;

  const identify = async (
    tenantId: string,
    clientIp: string,
    userAgent: string,
    day: DayKey,
  ): Promise<string> =>
    visitorDayHash({ ip: clientIp, userAgent, tenantId, salt: await salts.saltFor(day) });

  /** Frecuencia del visitante: eventos aceptados en el ultimo minuto (los rechazados no se guardan). */
  const recentFor = (
    tenantId: string,
    day: DayKey,
    hash: string,
    now: Date,
  ): Promise<RecentVisitorEvent[]> =>
    repository.recentVisitorEvents(
      tenantId,
      day,
      hash,
      new Date(now.getTime() - VISITOR_RATE_WINDOW_MS),
    );

  return {
    /** Lote del beacon (`POST /public/events`). */
    async ingestEvents(input: {
      tenantId: string;
      clientIp: string;
      body: unknown;
    }): Promise<IngestOutcome> {
      const { tenantId, clientIp } = input;
      const now = clock.now();
      const day = utcDayKey(now);
      const rejected: RejectionCounts = {};

      // Zod: el sobre y, uno por uno, los eventos.
      const envelope = BatchEnvelopeSchema.safeParse(input.body);
      if (!envelope.success) {
        addRejection(rejected, "invalid_payload");
        await repository.recordRejections(tenantId, day, rejected);
        return { accepted: 0, rejected };
      }
      const { context } = envelope.data;
      const events: BeaconEvent[] = [];
      for (const raw of envelope.data.events) {
        const parsed = BeaconEventSchema.safeParse(raw);
        if (parsed.success) events.push(parsed.data);
        else addRejection(rejected, "invalid_payload");
      }

      const accepted = await processEvents({
        tenantId,
        clientIp,
        context,
        events,
        now,
        day,
        rejected,
      });
      await repository.recordRejections(tenantId, day, rejected);
      return { accepted, rejected };
    },

    /** Busqueda del sitio (`POST /public/searches`). El user-agent llega firmado en un header (ver el protocolo). */
    async ingestSearch(input: {
      tenantId: string;
      clientIp: string;
      userAgent: string;
      body: unknown;
    }): Promise<IngestOutcome> {
      const { tenantId, clientIp, userAgent } = input;
      const now = clock.now();
      const day = utcDayKey(now);
      const rejected: RejectionCounts = {};

      const parsed = PublicSearchEventSchema.safeParse(input.body);
      if (!parsed.success) {
        addRejection(rejected, "invalid_payload");
        await repository.recordRejections(tenantId, day, rejected);
        return { accepted: 0, rejected };
      }
      const search = parsed.data;
      const slugs = [search.propertyType, search.locality, search.neighborhood];
      if (slugs.some((slug) => slug !== undefined && !SEARCH_SLUG.test(slug))) {
        addRejection(rejected, "invalid_payload");
        await repository.recordRejections(tenantId, day, rejected);
        return { accepted: 0, rejected };
      }
      if (isbot(userAgent)) {
        addRejection(rejected, "bot_user_agent");
        await repository.recordRejections(tenantId, day, rejected);
        return { accepted: 0, rejected };
      }

      const hash = await identify(tenantId, clientIp, userAgent, day);
      await repository.lockVisitor(tenantId, hash);
      const recent = await recentFor(tenantId, day, hash, now);
      if (recent.length >= config.visitorMaxEventsPerMinute) {
        addRejection(rejected, "visitor_rate_exceeded");
        await repository.recordRejections(tenantId, day, rejected);
        return { accepted: 0, rejected };
      }
      const filtersKey = searchFiltersKey(search);
      const since = new Date(now.getTime() - config.duplicateWindowMs);
      const keys = await repository.recentSearchKeys(tenantId, day, hash, since);
      if (keys.includes(filtersKey)) {
        addRejection(rejected, "duplicate");
        await repository.recordRejections(tenantId, day, rejected);
        return { accepted: 0, rejected };
      }

      // La busqueda cuenta como evento `search` (frecuencia y resumen) y deja su detalle en `SearchEvent`.
      await repository.insertEvents([
        {
          tenantId,
          day,
          eventType: "search",
          pageType: "listing",
          section: null,
          listingId: null,
          postId: null,
          entry: null,
          channel: null,
          platform: null,
          campaign: null,
          device: deviceFromUserAgent(userAgent),
          locale: search.locale,
          country: null,
          region: null,
          visitorDayHash: hash,
          occurredAt: now,
        },
      ]);
      await repository.insertSearch({
        tenantId,
        day,
        occurredAt: now,
        visitorDayHash: hash,
        filtersKey,
        locale: search.locale,
        operation: search.operation ?? null,
        propertyType: search.propertyType ?? null,
        locality: search.locality ?? null,
        neighborhood: search.neighborhood ?? null,
        currency: search.currency ?? null,
        priceMin: search.priceMin ?? null,
        priceMax: search.priceMax ?? null,
        rooms: search.rooms ?? null,
        bedrooms: search.bedrooms ?? null,
        resultCount: search.resultCount,
      });
      await repository.recordRejections(tenantId, day, rejected);
      return { accepted: 1, rejected };
    },
  };

  /** Capas 3, 6, frecuencia, clasificacion y deduplicacion sobre los eventos que pasaron Zod. */
  async function processEvents(args: {
    tenantId: string;
    clientIp: string;
    context: IngestContext;
    events: BeaconEvent[];
    now: Date;
    day: DayKey;
    rejected: RejectionCounts;
  }): Promise<number> {
    const { tenantId, clientIp, context, events, now, day, rejected } = args;
    if (events.length === 0) return 0;

    // Capa 3: user-agent de bot conocido. El lote entero comparte user-agent.
    if (isbot(context.userAgent)) {
      addRejection(rejected, "bot_user_agent", events.length);
      return 0;
    }

    // Capa 6: dominio de referrer bloqueado.
    const candidates = events.filter((event) => {
      const host = event.signals?.referrerHost;
      if (host !== undefined && isSpamReferrerHost(host)) {
        addRejection(rejected, "spam_referrer");
        return false;
      }
      return true;
    });
    if (candidates.length === 0) return 0;

    const hash = await identify(tenantId, clientIp, context.userAgent, day);
    // Chequeo y registro atomicos por visitante: el candado vive hasta el commit del request (BUG-M6-06-1).
    await repository.lockVisitor(tenantId, hash);
    const device = deviceFromUserAgent(context.userAgent);
    const recent = await recentFor(tenantId, day, hash, now);
    const duplicateSince = now.getTime() - config.duplicateWindowMs;
    const seen = new Set(
      recent
        .filter((row) => row.occurredAt.getTime() >= duplicateSince)
        .map((row) => dedupKey(row)),
    );
    const needsOwnHosts = candidates.some((event) => event.signals?.referrerHost !== undefined);
    const ownHosts = needsOwnHosts ? await repository.ownHosts(tenantId) : [];

    const rows: MetricEventInsert[] = [];
    // D34: apariciones en resultados. Suman a un contador diario por publicacion; ademas dejan una fila LIVIANA de frecuencia
    // (sin `listingId`: solo tipo, dispositivo, idioma y el hash diario, como cualquier evento) para que cuenten en el tope por
    // visitante entre requests. El resumen las agrupa como su propio tipo: no son `page_view` ni otra cosa.
    const impressions: Array<readonly string[]> = [];
    const seenImpressions = new Set<string>();
    let impressionsThisMinute = recent.filter(
      (row) => row.eventType === "search_impression",
    ).length;
    for (const event of candidates) {
      // Capa 4: frecuencia (eventos ya guardados en el ultimo minuto + los aceptados de este lote, de cualquier tipo).
      if (recent.length + rows.length >= config.visitorMaxEventsPerMinute) {
        addRejection(rejected, "visitor_rate_exceeded");
        continue;
      }
      if (event.type === "search_impression") {
        // Topes propios: por lote y por visitante y minuto (el excedente no suma ni deja fila).
        if (
          impressions.length >= MAX_SEARCH_IMPRESSIONS_PER_BATCH ||
          impressionsThisMinute >= MAX_SEARCH_IMPRESSIONS_PER_VISITOR_PER_MINUTE
        ) {
          addRejection(rejected, "visitor_rate_exceeded");
          continue;
        }
        // Misma pagina de resultados repetida en el mismo lote: se cuenta una vez.
        const key = [...(event.listingIds ?? [])].sort().join(",");
        if (seenImpressions.has(key)) {
          addRejection(rejected, "duplicate");
          continue;
        }
        seenImpressions.add(key);
        impressions.push(event.listingIds ?? []);
        impressionsThisMinute += 1;
        rows.push({
          tenantId,
          day,
          eventType: "search_impression",
          pageType: event.pageType,
          section: null,
          listingId: null,
          postId: null,
          entry: null,
          channel: null,
          platform: null,
          campaign: null,
          device,
          locale: event.locale,
          country: context.country ?? null,
          region: context.region ?? null,
          visitorDayHash: hash,
          occurredAt: now,
        });
        continue;
      }
      // Canal, plataforma y campania: de cualquier evento que traiga `signals` (D34: el sitio reenvia las de la ENTRADA de
      // la carga en los eventos posteriores, desde memoria). Misma clasificacion y mismo filtro de spam de referrer.
      // Sin `signals` el evento queda sin atribucion.
      const traffic =
        event.signals === undefined
          ? undefined
          : classifyTraffic(sanitizeSignals(event.signals), { ownHosts });
      const row: MetricEventInsert = {
        tenantId,
        day,
        eventType: event.type,
        pageType: event.pageType,
        section: event.section ?? null,
        listingId: event.listingId ?? null,
        postId: event.postId ?? null,
        // D33: solo `page_view`. Ausente = entrada (`null`, igual que los eventos anteriores a D33).
        entry: event.type === "page_view" && event.entry !== undefined ? event.entry : null,
        channel: traffic?.channel ?? null,
        platform: traffic?.platform ?? null,
        campaign: traffic?.campaign ?? null,
        device,
        locale: event.locale,
        country: context.country ?? null,
        region: context.region ?? null,
        visitorDayHash: hash,
        occurredAt: now,
      };
      // Deduplicacion: mismo visitante + tipo + entidad dentro de la ventana corta.
      const key = dedupKey(row);
      if (seen.has(key)) {
        addRejection(rejected, "duplicate");
        continue;
      }
      seen.add(key);
      rows.push(row);
    }
    await repository.insertEvents(rows);
    await recordImpressions(tenantId, now, impressions);
    return rows.length;
  }

  /**
   * D34: suma las apariciones al contador diario (dia de `Tenant.timezone`). Cada id se valida contra la base: tiene que
   * ser una publicacion `published` del tenant de la firma (el contexto, nunca el cuerpo); los demas se descartan EN
   * SILENCIO (sin rechazo, sin error: no se le dice al visitante que el id existe en otro tenant). Un id repetido en dos
   * paginas del mismo lote cuenta dos apariciones.
   */
  async function recordImpressions(
    tenantId: string,
    now: Date,
    events: ReadonlyArray<readonly string[]>,
  ): Promise<void> {
    if (events.length === 0) return;
    const valid = new Set(
      await repository.publishedListingIds(tenantId, [...new Set(events.flat())]),
    );
    const counts = new Map<string, number>();
    for (const ids of events) {
      for (const id of ids) if (valid.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    if (counts.size === 0) return;
    const timezone = await repository.tenantTimezone(tenantId);
    await repository.addImpressions(tenantId, toDayKey(now, timezone), counts);
  }
}

export type MetricsIngestService = ReturnType<typeof createMetricsIngestService>;
