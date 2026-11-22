import { addDays, toDayKey, utcDayKey, type DayKey } from "@smartprop/shared";

/**
 * Tiempo del resumen de metricas (L06, D18, RN-10). Funciones PURAS: el reloj lo da el llamador (`Clock`).
 *
 * El dia de metricas es un dia del calendario de `Tenant.timezone`. Su ventana en UTC es `[inicio, fin)`, con el
 * inicio en la medianoche local. Las ventanas de un tenant son CONTIGUAS: la del dia D empieza donde termino la del
 * dia anterior ya resumido (no donde cae la medianoche de la zona vigente). Asi, si el tenant cambia de zona
 * horaria, ningun evento queda sin resumir ni se cuenta dos veces: la medianoche "nueva" solo manda hacia
 * adelante (fin de la ventana).
 */

/** El cron nocturno corre a las 03:00 hora local de cada tenant (L06). */
export const SUMMARY_HOUR_LOCAL = 3;

const HOUR_MS = 3_600_000;

/** Desfase de la zona respecto de UTC (ms) en un instante: `hora local - hora UTC`. */
function offsetMs(instantMs: number, timeZone: string): number {
  const seconds = Math.floor(instantMs / 1000) * 1000;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(seconds));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return asUtc - seconds;
}

/**
 * Instante UTC de la medianoche local (00:00) de `day` en `timeZone`. Dos pasadas para resolver el desfase
 * con el horario de verano; si la medianoche no existe (salto de reloj a las 00:00) devuelve el primer instante
 * valido de ese dia.
 */
export function zonedDayStart(day: DayKey, timeZone: string): Date {
  const [year, month, dayOfMonth] = day.split("-").map(Number) as [number, number, number];
  const naive = Date.UTC(year, month - 1, dayOfMonth);
  const first = naive - offsetMs(naive, timeZone);
  const second = naive - offsetMs(first, timeZone);
  // Iguales salvo en un salto de reloj que se come la medianoche: ahi `second` cae una hora antes, en el dia anterior;
  // el dia empieza en el primer instante valido, el mayor de los dos.
  return new Date(Math.max(first, second));
}

export interface SummaryWindow {
  day: DayKey;
  timezone: string;
  /** Inclusive. */
  windowStart: Date;
  /** Exclusivo. */
  windowEnd: Date;
}

/**
 * Ventana del dia `day`. `previousEnd` es el fin de la ventana del dia anterior ya resumido: si existe, la nueva
 * ventana empieza ahi (contigua). El fin nunca queda antes del inicio (un cambio de zona hacia el este puede
 * dejar una ventana vacia, nunca negativa).
 */
export function summaryWindow(
  day: DayKey,
  timeZone: string,
  previousEnd: Date | null,
): SummaryWindow {
  const start = previousEnd ?? zonedDayStart(day, timeZone);
  const naturalEnd = zonedDayStart(addDays(day, 1), timeZone);
  return {
    day,
    timezone: timeZone,
    windowStart: start,
    windowEnd: naturalEnd.getTime() < start.getTime() ? start : naturalEnd,
  };
}

/**
 * Ultimo dia del tenant que ya debe estar resumido: el dia D esta vencido cuando pasaron las 03:00 locales de
 * D+1. Corrido 3 h hacia atras, "hoy" sigue siendo el dia anterior hasta esa hora.
 */
export function lastDueDay(now: Date, timeZone: string): DayKey {
  return addDays(toDayKey(new Date(now.getTime() - SUMMARY_HOUR_LOCAL * HOUR_MS), timeZone), -1);
}

/** Dias vencidos y pendientes, de `after + 1` a `dueThrough` (ambos incluidos), a lo sumo `max`. */
export function pendingDays(after: DayKey, dueThrough: DayKey, max: number): DayKey[] {
  const days: DayKey[] = [];
  for (let day = addDays(after, 1); day <= dueThrough && days.length < max; day = addDays(day, 1)) {
    days.push(day);
  }
  return days;
}

/** Dias de retencion del crudo (D3, modelo-datos 4.4): el crudo con mas de 30 dias (dia UTC) se borra si tiene resumen. */
export const RAW_RETENTION_DAYS = 30;

/** Primer dia UTC que se CONSERVA: el crudo de dias anteriores y con resumen se puede borrar. */
export function rawRetentionCutoffDay(now: Date): DayKey {
  return addDays(utcDayKey(now), -RAW_RETENTION_DAYS);
}

/**
 * Tope del calculo en vivo: se quedan los `max` dias abiertos MAS RECIENTES; si hubo mas, `truncated` es `true` y los
 * anteriores no se calculan (sus numeros pueden estar incompletos). `windows` viene ordenado por dia ascendente.
 */
export function capOpenWindows(
  windows: readonly SummaryWindow[],
  max: number,
): { windows: SummaryWindow[]; truncated: boolean } {
  const sorted = [...windows].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return sorted.length > max
    ? { windows: sorted.slice(sorted.length - max), truncated: true }
    : { windows: sorted, truncated: false };
}

/**
 * Dias del rango que el panel calcula EN VIVO del crudo (D3: el crudo sirve para el "hoy" en vivo): los que no tienen
 * marcador de resumen y no son futuros. Cada uno recibe la ventana que el resumen nocturno le daria (`summaryWindow`,
 * encadenada al fin del ultimo marcador), de modo que vivo(dia) == resumen(dia) para el mismo crudo (MET-06) y el numero
 * no salta cuando el cron resume el dia. Funcion PURA: el reloj (`today`) lo da el llamador.
 *
 * - `last`: el ultimo marcador del tenant (su dia y el fin de su ventana), o `null` si nunca se resumio.
 * - Los dias posteriores a `last.day` se encadenan (el primero empieza donde termino la ventana del marcador, como hace
 *   el cron); los demas dias sin marcador (antes del primer resumen) usan su ventana natural.
 */
export function openDayWindows(input: {
  from: DayKey;
  to: DayKey;
  marked: readonly DayKey[];
  last: { day: DayKey; windowEnd: Date } | null;
  timezone: string;
  today: DayKey;
}): SummaryWindow[] {
  const { from, timezone, last } = input;
  const marked = new Set(input.marked);
  const upTo = input.to < input.today ? input.to : input.today;
  const windows: SummaryWindow[] = [];
  const keep = (window: SummaryWindow): void => {
    if (window.day >= from && !marked.has(window.day)) windows.push(window);
  };
  // Antes del primer resumen (o todos, si nunca hubo): ventana natural del dia.
  const naturalTo = last && last.day < upTo ? last.day : upTo;
  for (let day = from; day <= naturalTo; day = addDays(day, 1)) {
    keep(summaryWindow(day, timezone, null));
  }
  // Despues del ultimo marcador: ventanas encadenadas (se recorren desde el primero aunque `from` sea posterior).
  if (last) {
    let previousEnd: Date | null = last.windowEnd;
    for (let day = addDays(last.day, 1); day <= upTo; day = addDays(day, 1)) {
      const window = summaryWindow(day, timezone, previousEnd);
      keep(window);
      previousEnd = window.windowEnd;
    }
  }
  return windows;
}
