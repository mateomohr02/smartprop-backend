import { addDays, DayKeySchema, type DayKey } from "@smartprop/shared";
import { tenantIsolationPolicy } from "./rls.js";

/**
 * Particiones diarias (UTC) de `MetricEvent` (D3, L05, modelo-datos E05, RT-06). La partición es por la fecha
 * UTC de `occurredAt`; el resumen nocturno corta el día en la zona horaria del tenant (M6-03), no acá.
 *
 * Un solo lugar arma el DDL: lo usan la migración 020 (ventana inicial) y el job `metrics-partitions` del
 * worker (ventana móvil). El nombre y las fechas salen SIEMPRE de un `DayKey` validado: nunca de un request.
 *
 * Cada partición lleva su propio `ENABLE` + `FORCE` RLS y la política `tenant_isolation`: una consulta directa
 * a la partición (que no pasa por las políticas del padre) sigue filtrada por tenant, y el catálogo de la
 * suite de aislamiento exige RLS forzado en toda tabla con `tenantId`. Los privilegios del rol `app` son los
 * del padre (SELECT, INSERT y, desde M6-03, DELETE: el job de retención borra el crudo con resumen por tenant, bajo RLS;
 * nunca UPDATE). Borrar la partición entera (DROP) requiere el rol dueño y no lo hace el worker.
 */
export const METRIC_EVENT_TABLE = "MetricEvent";

/** `2026-11-14` -> `MetricEvent_20261114`. */
export function metricPartitionName(day: DayKey): string {
  const parsed = DayKeySchema.parse(day);
  return `${METRIC_EVENT_TABLE}_${parsed.replaceAll("-", "")}`;
}

/** Patrón del nombre de una partición diaria (para reconocerlas en `pg_class`). */
export const METRIC_PARTITION_NAME_REGEX = /^MetricEvent_\d{8}$/;

/** Días del `from` al `to` inclusive. */
export function metricPartitionDays(from: DayKey, to: DayKey): DayKey[] {
  DayKeySchema.parse(from);
  DayKeySchema.parse(to);
  const days: DayKey[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
  return days;
}

/**
 * Sentencias que crean la partición de `day` con su RLS y sus privilegios. NO es idempotente (la política no
 * admite `IF NOT EXISTS`): el que llama solo la usa para días que todavía no existen.
 */
export function metricPartitionStatements(day: DayKey): string[] {
  const name = metricPartitionName(day);
  const next = addDays(day, 1);
  return [
    `CREATE TABLE "${name}" PARTITION OF "${METRIC_EVENT_TABLE}" FOR VALUES FROM ('${day}') TO ('${next}')`,
    tenantIsolationPolicy(name),
    `GRANT SELECT, INSERT, DELETE ON "${name}" TO app`,
  ];
}

/** Las sentencias de varias particiones, en orden. */
export function metricPartitionsDdl(days: readonly DayKey[]): string {
  return days
    .flatMap((day) => metricPartitionStatements(day))
    .map((statement) => `${statement.trim().replace(/;\s*$/, "")};`)
    .join("\n");
}
