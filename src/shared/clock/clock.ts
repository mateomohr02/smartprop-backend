/**
 * Reloj inyectable. TODA logica temporal (reintentos, plazos, cortes de dia, cron) lee la hora de un
 * `Clock` y no de `new Date()` / `Date.now()`: asi las pruebas mueven el tiempo sin esperar.
 * Las fechas son siempre UTC; el dia "de negocio" de un tenant se obtiene con `localDay` y su `timezone`.
 */
export interface Clock {
  now(): Date;
}

/** Reloj de produccion. Es el unico lugar (junto con `FakeClock`) donde se lee la hora del sistema. */
export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

/** Reloj de prueba: no avanza solo; se mueve con `advance`/`set`. */
export class FakeClock implements Clock {
  private current: number;

  constructor(start: Date | string | number = "2026-01-01T00:00:00.000Z") {
    this.current = new Date(start).getTime();
    if (Number.isNaN(this.current)) throw new RangeError("FakeClock: fecha inicial invalida");
  }

  now(): Date {
    return new Date(this.current);
  }

  /** Avanza `ms` milisegundos (no admite retroceder: usar `set`). */
  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError("FakeClock.advance: ms invalido");
    this.current += ms;
  }

  set(to: Date | string | number): void {
    const value = new Date(to).getTime();
    if (Number.isNaN(value)) throw new RangeError("FakeClock.set: fecha invalida");
    this.current = value;
  }
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

function partsOf(date: Date, timezone: string): Record<string, number> {
  if (!isValidTimezone(timezone)) throw new RangeError(`Zona horaria invalida: ${timezone}`);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const out: Record<string, number> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  return out;
}

/** Dia calendario (`YYYY-MM-DD`) en la zona horaria dada: el "dia" de las metricas y del cron de un tenant. */
export function localDay(date: Date, timezone: string): string {
  const p = partsOf(date, timezone);
  const pad = (n: number | undefined, width: number): string => String(n).padStart(width, "0");
  return `${pad(p.year, 4)}-${pad(p.month, 2)}-${pad(p.day, 2)}`;
}

/** Desfase (ms) de la zona respecto de UTC en el instante dado: hora local - hora UTC. */
function offsetMs(date: Date, timezone: string): number {
  const p = partsOf(date, timezone);
  const asUtc = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Instante UTC en que empieza el dia local de `date` en `timezone`. */
export function startOfLocalDay(date: Date, timezone: string): Date {
  const p = partsOf(date, timezone);
  const localMidnightAsUtc = Date.UTC(p.year!, p.month! - 1, p.day!);
  // Dos pasadas: el desfase puede cambiar entre el instante dado y la medianoche (horario de verano).
  let guess = localMidnightAsUtc - offsetMs(date, timezone);
  guess = localMidnightAsUtc - offsetMs(new Date(guess), timezone);
  return new Date(guess);
}
