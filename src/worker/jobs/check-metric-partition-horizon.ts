import type { Sequelize } from "sequelize";
import { readPartitionHorizon } from "../../db/metric-partition-horizon.js";
import type { Clock } from "../../shared/clock/index.js";
import type { ErrorRecorder } from "../../shared/errorlog/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";

/**
 * VERIFICACION DEL HORIZONTE DE PARTICIONES (cron `metrics-horizon` y chequeo de arranque del worker, M6-02).
 * SOLO LECTURA: mide cuantos dias por delante de hoy (UTC) tienen particion de `MetricEvent` con el rol `app`. Crear
 * las particiones es de `db:ensure-partitions` (rol de migraciones, en cada despliegue); el worker no tiene
 * credencial de DDL.
 *
 *  - quedan < 60 dias  -> alerta (`ErrorLog`, sin datos personales: solo un tipo fijo; los dias van al log);
 *  - quedan < 3 dias   -> alerta critica; ademas el worker FALLA AL ARRANCAR en produccion (ver `worker.ts`):
 *    una ingesta sin particion devuelve 5xx, y mas vale enterarse en el despliegue que de madrugada.
 * Idempotente: no cambia nada salvo el contador del mismo `ErrorLog`.
 */
export const HORIZON_WARN_DAYS = 60;
export const HORIZON_CRITICAL_DAYS = 3;

export type HorizonLevel = "ok" | "warn" | "critical";

export interface HorizonCheckDeps {
  sequelize: Sequelize;
  errorLog?: ErrorRecorder;
  logger?: RunnerLogger;
}

export interface HorizonCheckResult {
  days: number;
  level: HorizonLevel;
}

export function horizonLevel(days: number): HorizonLevel {
  if (days < HORIZON_CRITICAL_DAYS) return "critical";
  if (days < HORIZON_WARN_DAYS) return "warn";
  return "ok";
}

export async function checkMetricPartitionHorizon(
  deps: HorizonCheckDeps,
  clock: Clock,
): Promise<HorizonCheckResult> {
  const { days } = await readPartitionHorizon(deps.sequelize, clock);
  const level = horizonLevel(days);
  if (level !== "ok") {
    deps.logger?.error({ days, level }, "horizonte de particiones de metricas bajo");
    await deps.errorLog?.recordError({
      source: "api",
      errorType:
        level === "critical" ? "MetricPartitionHorizonCritical" : "MetricPartitionHorizonLow",
      message: `Quedan pocos dias con particion de MetricEvent (minimo ${HORIZON_WARN_DAYS}): correr db:ensure-partitions`,
      route: "worker:metrics-horizon",
    });
  }
  return { days, level };
}
