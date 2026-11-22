import { toDayKey, type DayKey } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { createMetricQueryRepository } from "../../db/repositories/metric-query.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { openDayWindows, type SummaryWindow } from "./metrics.time.js";

/**
 * Ventanas de los dias del rango que todavia no tienen marcador de resumen: los que cualquier lector de `MetricSummary` del
 * panel calcula EN VIVO del crudo (tiempo real, D3; `withSummarySource`). Una sola fuente para metricas, propiedades y blog.
 * Corre en la transaccion del request (`app.tenant_id` + RLS); el tenant lo pasa el llamador desde el contexto.
 */
export type OpenWindowsResolver = (
  tenantId: string,
  range: { from: DayKey; to: DayKey },
  timezone: string,
) => Promise<SummaryWindow[]>;

export function createOpenWindowsResolver(deps: {
  sequelize: Sequelize;
  clock: Clock;
}): OpenWindowsResolver {
  const repository = createMetricQueryRepository(deps.sequelize);
  return async (tenantId, range, timezone) => {
    const state = await repository.summaryState(tenantId, range.from, range.to);
    return openDayWindows({
      from: range.from,
      to: range.to,
      marked: state.marked,
      last: state.last,
      timezone,
      today: toDayKey(deps.clock.now(), timezone),
    });
  };
}
