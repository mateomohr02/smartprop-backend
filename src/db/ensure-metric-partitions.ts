import { addDays, utcDayKey, type DayKey } from "@smartprop/shared";
import type { Clock } from "../shared/clock/index.js";
import type { PartitionAdmin } from "./metric-partition-admin.js";
import { metricPartitionDays } from "./metric-partitions.js";

export { createPgPartitionAdmin, type PartitionAdmin } from "./metric-partition-admin.js";

/**
 * ASEGURA LAS PARTICIONES DIARIAS DE `MetricEvent` (comando `db:ensure-partitions`, M6-02; D3, L05, RT-06).
 * Crea las que falten de AYER a HOY + `horizonDays` (por defecto 365). IDEMPOTENTE: correrlo dos veces no cambia
 * nada. Se invoca en cada despliegue, junto con las migraciones, con la conexion del rol de migraciones: el rol
 * `app` no puede crear tablas (D18) y el worker NO lleva ninguna credencial privilegiada (decision del humano).
 *
 * Que NO hace: borrar particiones vencidas. El borrado del crudo (30 dias) solo puede ocurrir si el resumen de
 * esos dias existe (L06, MET-07) y es del resumen nocturno de M6-03.
 *
 * Seguridad operativa: crea en LOTES (una transaccion por lote, con `lock_timeout` y `statement_timeout` fijados
 * por el administrador) y REINTENTA cada lote con espera creciente: si una sentencia no consigue el candado, no
 * frena la ingesta ni deja un despliegue colgado.
 */
export const DEFAULT_PARTITION_HORIZON_DAYS = 365;
/** Dias por transaccion de DDL: acota cuanto tiempo se retiene el candado del padre. */
export const PARTITION_BATCH_DAYS = 31;
export const PARTITION_RETRY_ATTEMPTS = 3;
const RETRY_BASE_MS = 500;

export interface EnsurePartitionsDeps {
  admin: PartitionAdmin;
  /** Dias hacia adelante (ademas de hoy) que deben tener particion. Por defecto 365. */
  horizonDays?: number;
  /** Intentos por lote (por defecto 3). */
  attempts?: number;
  /** Espera entre intentos (inyectable en pruebas). */
  sleep?: (ms: number) => Promise<void>;
  /** Aviso de un lote que se reintenta (sin datos de nadie: solo conteos). */
  onRetry?: (info: { attempt: number; days: number }) => void;
}

export interface EnsurePartitionsSummary {
  /** Particiones creadas en esta pasada. */
  created: DayKey[];
  /** Particiones que ya existian dentro de la ventana. */
  existing: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export async function ensureMetricPartitions(
  deps: EnsurePartitionsDeps,
  clock: Clock,
): Promise<EnsurePartitionsSummary> {
  const horizon = deps.horizonDays ?? DEFAULT_PARTITION_HORIZON_DAYS;
  const attempts = deps.attempts ?? PARTITION_RETRY_ATTEMPTS;
  const sleep = deps.sleep ?? defaultSleep;
  const today = utcDayKey(clock.now());
  // Tambien "ayer": un evento con el reloj del servidor apenas pasada la medianoche no debe depender del comando.
  const wanted = metricPartitionDays(addDays(today, -1), addDays(today, horizon));
  const existing = new Set(await deps.admin.existingDays());
  const missing = wanted.filter((day) => !existing.has(day));

  for (let i = 0; i < missing.length; i += PARTITION_BATCH_DAYS) {
    const batch = missing.slice(i, i + PARTITION_BATCH_DAYS);
    for (let attempt = 1; ; attempt += 1) {
      try {
        await deps.admin.createPartitions(batch);
        break;
      } catch (error) {
        if (attempt >= attempts) throw error;
        deps.onRetry?.({ attempt, days: batch.length });
        await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
      }
    }
  }
  return { created: missing, existing: wanted.length - missing.length };
}
