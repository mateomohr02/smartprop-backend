import { utcDayKey, type DayKey } from "@smartprop/shared";

/**
 * SQL de agregacion de metricas COMPARTIDO entre el resumen nocturno (L06) y el panel en vivo (D3: el crudo "sirve para
 * el hoy en vivo"). Existe para que haya UNA sola regla de agregacion: el resumen la persiste en `MetricSummary` y el
 * panel la calcula al vuelo para los dias que todavia no tienen marcador (`MetricSummaryDay`). Si se cambia aca, cambian
 * los dos a la vez (MET-06: vivo(dia) == resumen(dia) para el mismo crudo).
 *
 * Solo SQL puro y parametros `$n`: ningun identificador sale de un dato. Todo corre en la transaccion del contexto
 * (RLS con `app.tenant_id`) y filtra ademas por `tenantId`.
 */

/** Ventana de un dia sin resumir: el dia del calendario del tenant y su ventana UTC `[start, end)`. */
export interface OpenWindow {
  day: DayKey;
  windowStart: Date;
  windowEnd: Date;
}

/** Visitantes unicos del dia = hashes distintos con `page_view` (la misma regla del marcador y de la serie del panel). */
export const UNIQUE_VISITORS_SQL = `count(DISTINCT e."visitorDayHash") FILTER (WHERE e."eventType" = 'page_view')`;

/**
 * Cota de dias UTC `[min, max]` que tocan las ventanas (poda de particiones de `MetricEvent`). El fin de la ventana es
 * exclusivo: una ventana que termina justo a las 00:00Z no toca el dia UTC siguiente.
 */
export function utcBounds(windows: readonly OpenWindow[]): [DayKey, DayKey] {
  const lastInstant = (window: OpenWindow): Date =>
    new Date(Math.max(window.windowStart.getTime(), window.windowEnd.getTime() - 1));
  let min = utcDayKey(windows[0]!.windowStart);
  let max = utcDayKey(lastInstant(windows[0]!));
  for (const window of windows) {
    const start = utcDayKey(window.windowStart);
    const end = utcDayKey(lastInstant(window));
    if (start < min) min = start;
    if (end > max) max = end;
  }
  return [min, max];
}

/** Los tres parametros `$n` (tenant, dia UTC minimo y maximo) que la agregacion necesita. */
export interface AggregateParams {
  tenant: string;
  fromDay: string;
  toDay: string;
}

/**
 * Agregado de eventos por ventana y todas las dimensiones: LA regla del resumen. `windows` es una fuente SQL con las
 * columnas `"day"`, `"windowStart"`, `"windowEnd"` y el alias `w` (una ventana para el cron; `unnest` de varias para el panel en vivo).
 *
 * `entries`: visitas que empezaron en esa pagina = `page_view` de ENTRADA con atribucion. Desde D34 cualquier evento de la
 * carga de documento puede llevar la atribucion de la entrada (el sitio reenvia las `signals` desde memoria), asi que
 * `channel` ya no distingue la entrada: se exige tambien `entry` verdadero o ausente.
 * La atribucion ya la clasifico la ingesta: aca se agrupa tal cual, sin reclasificar.
 * `visits` (D33): entradas al sitio = `page_view` con `entry` verdadero o AUSENTE (`NULL`: eventos anteriores a D33, que
 * no se pueden distinguir y cuentan como entradas). Es el numero de "Visitas" del panel; `count` son las "Paginas vistas".
 */
export function eventAggregateSelect(windows: string, p: AggregateParams): string {
  return `SELECT e."tenantId", w."day", e."eventType", e."pageType", e."section",
                 COALESCE(e."listingId", e."postId") AS "entityId", e."channel", e."platform", e."campaign",
                 e."device", e."locale", e."country", e."region",
                 count(*)::int AS "count",
                 count(DISTINCT e."visitorDayHash")::int AS "uniqueVisitors",
                 (count(*) FILTER (WHERE e."eventType" = 'page_view' AND e."entry" IS NOT FALSE AND e."channel" IS NOT NULL))::int AS "entries",
                 (count(*) FILTER (WHERE e."eventType" = 'page_view' AND e."entry" IS NOT FALSE))::int AS "visits"
          FROM ${windows}
          JOIN "MetricEvent" e ON e."tenantId" = ${p.tenant}::uuid
           AND e."occurredAt" >= w."windowStart" AND e."occurredAt" < w."windowEnd"
          WHERE e."day" BETWEEN ${p.fromDay}::date AND ${p.toDay}::date
          GROUP BY e."tenantId", w."day", e."eventType", e."pageType", e."section",
                   COALESCE(e."listingId", e."postId"), e."channel", e."platform", e."campaign", e."device",
                   e."locale", e."country", e."region"`;
}

/** Una sola ventana como fuente (la del cron). */
export const singleWindow = (day: string, start: string, end: string): string =>
  `(SELECT ${day}::date AS "day", ${start}::timestamptz AS "windowStart", ${end}::timestamptz AS "windowEnd") w`;

/** Varias ventanas como fuente (el panel en vivo): tres arreglos paralelos. */
export const manyWindows = (days: string, starts: string, ends: string): string =>
  `unnest(${days}::date[], ${starts}::timestamptz[], ${ends}::timestamptz[]) AS w("day", "windowStart", "windowEnd")`;

const SUMMARY_COLUMNS = `"tenantId", "day", "eventType", "pageType", "section", "entityId", "channel", "platform",
  "campaign", "device", "locale", "country", "region", "count", "uniqueVisitors", "entries", "visits"`;

/**
 * Posiciones de los parametros del rango (tenant, desde, hasta) como texto SQL. Por defecto `$1`, `$2` y `$3` (la
 * convencion de las lecturas del panel de metricas); una consulta que ya usa esos numeros para otra cosa (el listado
 * publico, D41) pasa los suyos. Cada uno lleva su cast donde se usa (`::uuid`, `::date`).
 */
export interface RangeSlots {
  tenant: string;
  from: string;
  to: string;
}
const DEFAULT_SLOTS: RangeSlots = { tenant: "$1", from: "$2", to: "$3" };

/**
 * Cabecera `WITH "ms" AS (...)` con el resumen de metricas del rango: las filas de `MetricSummary` de los dias ya
 * resumidos MAS la agregacion en vivo (`eventAggregateSelect`) de los dias abiertos `open`. Un dia sin marcador no tiene
 * filas en `MetricSummary` (el cron escribe filas y marcador en la misma transaccion); aun asi la parte almacenada EXCLUYE
 * los dias abiertos (`"day" <> ALL(...)`): un dia nunca se cuenta dos veces, ni con datos inconsistentes.
 *
 * `bind` es la lista de parametros de la consulta que la usa; los parametros 1 (tenant), 2 (desde) y 3 (hasta) son
 * siempre los del rango. Agrega al final los arreglos de ventanas y devuelve el texto de la cabecera, con un espacio.
 */
export function withSummarySource(
  open: readonly OpenWindow[],
  bind: unknown[],
  slots: RangeSlots = DEFAULT_SLOTS,
): string {
  const stored = `SELECT ${SUMMARY_COLUMNS} FROM "MetricSummary"
    WHERE "tenantId" = ${slots.tenant}::uuid AND "day" BETWEEN ${slots.from}::date AND ${slots.to}::date`;
  if (open.length === 0) return `WITH "ms" AS (${stored}) `;
  const [minDay, maxDay] = utcBounds(open);
  const at = (value: unknown): string => {
    bind.push(value);
    return `$${String(bind.length)}`;
  };
  const days = at(open.map((window) => window.day));
  const starts = at(open.map((window) => window.windowStart));
  const ends = at(open.map((window) => window.windowEnd));
  const from = at(minDay);
  const to = at(maxDay);
  const live = eventAggregateSelect(manyWindows(days, starts, ends), {
    tenant: slots.tenant,
    fromDay: from,
    toDay: to,
  });
  return `WITH "ms" AS (${stored} AND "day" <> ALL(${days}::date[]) UNION ALL ${live}) `;
}

/**
 * Subconsulta de vistas del detalle por publicacion (`property_view`) del rango: una fila `(listingId, n)` por publicacion
 * con vistas, con la MISMA regla del panel y del resumen (dias resumidos + dias abiertos en vivo; paridad MET-06). La
 * comparten D40 (`visits30d` del panel) y D41 (orden `popular` del sitio). Las publicaciones sin vistas no tienen fila
 * (usar `COALESCE(n, 0)`). Autocontenida (lleva su propio `WITH`): se usa como `LEFT JOIN (...)`.
 */
export function listingViewsSubquery(
  open: readonly OpenWindow[],
  bind: unknown[],
  slots: RangeSlots,
): string {
  const head = withSummarySource(open, bind, slots);
  return `(${head}SELECT "entityId" AS "listingId", sum("count") AS "n" FROM "ms"
    WHERE "tenantId" = ${slots.tenant}::uuid AND "eventType" = 'property_view' AND "entityId" IS NOT NULL
      AND "day" BETWEEN ${slots.from}::date AND ${slots.to}::date
    GROUP BY "entityId")`;
}
