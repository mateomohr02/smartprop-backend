import { toDayKey, type DayKey } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { createMetricQueryRepository } from "../../db/repositories/metric-query.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { MAX_LIVE_OPEN_DAYS } from "./metrics.config.js";
import { capOpenWindows, openDayWindows, type SummaryWindow } from "./metrics.time.js";

/**
 * Ventanas de los dias del rango que todavia no tienen marcador de resumen: los que cualquier lector de `MetricSummary` del
 * panel calcula EN VIVO del crudo (tiempo real, D3; `withSummarySource`). Una sola fuente para metricas, propiedades y blog.
 * Corre en la transaccion del request (`app.tenant_id` + RLS); el tenant lo pasa el llamador desde el contexto.
 *
 * Tope: solo los `MAX_LIVE_OPEN_DAYS` dias abiertos mas recientes (acota el costo por request con el cron caido o un tenant
 * sin marcadores). Si habia mas Y en esas fechas anteriores hay crudo, `truncated` es `true`: no se calcularon y pueden estar
 * incompletas (un tenant nuevo, sin marcadores ni eventos, no dispara el aviso).
 */
export interface OpenWindows {
  windows: SummaryWindow[];
  /** Hay dias abiertos mas viejos que el tope: no se calcularon. */
  truncated: boolean;
}

export type OpenWindowsResolver = (
  tenantId: string,
  range: { from: DayKey; to: DayKey },
  timezone: string,
) => Promise<OpenWindows>;

export function createOpenWindowsResolver(deps: {
  sequelize: Sequelize;
  clock: Clock;
  /** Tope de dias abiertos (por defecto `MAX_LIVE_OPEN_DAYS`). */
  maxOpenDays?: number;
}): OpenWindowsResolver {
  const repository = createMetricQueryRepository(deps.sequelize);
  const max = deps.maxOpenDays ?? MAX_LIVE_OPEN_DAYS;
  return async (tenantId, range, timezone) => {
    const state = await repository.summaryState(tenantId, range.from, range.to);
    const all = openDayWindows({
      from: range.from,
      to: range.to,
      marked: state.marked,
      last: state.last,
      timezone,
      today: toDayKey(deps.clock.now(), timezone),
    });
    const capped = capOpenWindows(all, max);
    if (!capped.truncated) return capped;
    // El tope dejo dias afuera: solo se avisa si en ellos hay crudo (los dias anteriores al primer evento no pierden nada).
    const oldestKept = capped.windows[0]!;
    const dropped = all.filter((window) => window.day < oldestKept.day);
    const start = new Date(Math.min(...dropped.map((window) => window.windowStart.getTime())));
    const found = await repository.hasRawBetween(tenantId, start, oldestKept.windowStart);
    return { windows: capped.windows, truncated: found };
  };
}
