/**
 * Dias en el mercado (D3): dias de calendario, en la zona horaria del tenant, entre la primera publicacion
 * y el cierre (o "ahora" si sigue abierta). `null` si nunca se publico. Las pausas NO se descuentan: la
 * metrica mide cuanto tardo en venderse o alquilarse desde que salio al mercado (supuesto a confirmar).
 */
export function localDate(date: Date, timeZone: string): string {
  // `en-CA` formatea como AAAA-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function dayNumber(isoDate: string): number {
  const [year, month, day] = isoDate.split("-").map(Number);
  return Date.UTC(year!, month! - 1, day!) / 86_400_000;
}

export function daysOnMarket(
  publishedAt: Date | null,
  closedAt: Date | null,
  now: Date,
  timeZone: string,
): number | null {
  if (!publishedAt) return null;
  const end = closedAt ?? now;
  return Math.max(
    0,
    dayNumber(localDate(end, timeZone)) - dayNumber(localDate(publishedAt, timeZone)),
  );
}
