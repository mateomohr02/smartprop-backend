/**
 * Relleno de tiempo adaptativo (B7). Una respuesta que debe tardar lo mismo exista o no la cuenta se rellena
 * hasta el p99 de las ultimas muestras del trabajo REAL, acotado por un piso y un techo. Con un relleno FIJO,
 * un pedido mas lento que ese valor (base cargada) delata el camino real.
 *
 * Quien llama debe registrar SOLO muestras del camino real (cuentas existentes): las del camino ficticio
 * las controla el atacante (basta una inundacion de emails inexistentes, rapidos, para bajar el objetivo).
 */
export interface DurationPadding {
  /** Registra cuanto tardo el trabajo (sin relleno), en ms. */
  record(ms: number): void;
  /** Duracion total objetivo de la respuesta, en ms. */
  target(): number;
}

const MAX_SAMPLES = 200;
/** Con menos muestras el p99 no es fiable: se usa el piso. */
const MIN_SAMPLES = 10;

export function createDurationPadding(options: {
  floorMs: number;
  ceilingMs: number;
}): DurationPadding {
  const { floorMs, ceilingMs } = options;
  if (floorMs < 0 || ceilingMs < floorMs) throw new RangeError("relleno: piso/techo invalidos");
  const samples: number[] = [];

  return {
    record(ms) {
      samples.push(ms);
      if (samples.length > MAX_SAMPLES) samples.shift();
    },
    target() {
      if (samples.length < MIN_SAMPLES) return floorMs;
      const sorted = [...samples].sort((a, b) => a - b);
      const p99 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.99) - 1)] ?? 0;
      return Math.min(ceilingMs, Math.max(floorMs, p99));
    },
  };
}
