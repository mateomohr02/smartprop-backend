import { addDays, utcDayKey, type DayKey } from "@smartprop/shared";
import { metricPartitionDays } from "../../db/metric-partitions.js";
import type { PartitionAdmin } from "../../db/metric-partition-admin.js";
import type { Clock } from "../../shared/clock/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";

export { createPgPartitionAdmin, type PartitionAdmin } from "../../db/metric-partition-admin.js";

/**
 * MANTENIMIENTO DE PARTICIONES DE `MetricEvent` (cron `metrics-partitions`, M6-02; D3, L05, RT-06). Garantiza
 * que existan las particiones diarias (UTC) de hoy a `horizonDays` dias adelante, para que la ingesta nunca
 * falle por falta de particion. IDEMPOTENTE: solo crea las que faltan; correrlo dos veces no cambia nada.
 *
 * Que NO hace: borrar particiones vencidas. El borrado del crudo (30 dias) solo puede ocurrir si el resumen de
 * esos dias existe (L06, MET-07) y eso es del resumen nocturno de M6-03.
 *
 * Es DDL global (no toca filas ni recorre tenants): no usa contexto de tenant. Necesita un rol que pueda
 * crear tablas, y el rol `app` NO puede (D18: sin `CREATE`). Por eso recibe un `PartitionAdmin` con su propia
 * conexion; en produccion es la conexion del rol dueño (`PARTITION_ADMIN_DATABASE_URL`), usada SOLO por este
 * job y solo para estas sentencias (el nombre y las fechas salen de un `DayKey` validado, nunca de un request).
 */
export interface EnsurePartitionsDeps {
  admin: PartitionAdmin;
  logger?: RunnerLogger;
  /** Dias hacia adelante (ademas de hoy) que deben tener particion. Por defecto 7. */
  horizonDays?: number;
}

export interface EnsurePartitionsSummary {
  /** Particiones creadas en esta pasada. */
  created: DayKey[];
  /** Particiones que ya existian dentro de la ventana. */
  existing: number;
}

export const DEFAULT_PARTITION_HORIZON_DAYS = 7;

export async function ensureMetricPartitions(
  deps: EnsurePartitionsDeps,
  clock: Clock,
): Promise<EnsurePartitionsSummary> {
  const horizon = deps.horizonDays ?? DEFAULT_PARTITION_HORIZON_DAYS;
  const today = utcDayKey(clock.now());
  // Tambien "ayer": un evento con el reloj del servidor apenas pasada la medianoche no debe depender del job.
  const wanted = metricPartitionDays(addDays(today, -1), addDays(today, horizon));
  const existing = new Set(await deps.admin.existingDays());
  const missing = wanted.filter((day) => !existing.has(day));
  if (missing.length > 0) {
    await deps.admin.createPartitions(missing);
    deps.logger?.info({ created: missing.length }, "particiones de metricas creadas");
  }
  return { created: missing, existing: wanted.length - missing.length };
}
