import { METRIC_EVENT_TYPES } from "@smartprop/shared";
import { METRIC_EVENT_TABLE } from "../metric-partitions.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * M7-02 (decision de contrato de M7): el evento `post_interaction` (clicks en tarjetas de propiedad y CTAs de una nota)
 * se suma a `METRIC_EVENT_TYPES`. Las migraciones 020 y 023 generan su `CHECK` desde ese enum, asi que una base NUEVA ya
 * lo incluye; esta migracion lo agrega en las bases ya migradas (expand: ningun valor existente deja de valer).
 *
 * Se reemplaza el `CHECK` de `MetricEvent` (tabla particionada: la restriccion se propaga a todas las particiones) y el de
 * `MetricSummary`. No cambia RLS, privilegios ni datos. `down` vuelve a la lista SIN `post_interaction`: falla si ya hay
 * filas de ese tipo (no se las borra a escondidas).
 */

const WITHOUT_INTERACTION = METRIC_EVENT_TYPES.filter((type) => type !== "post_interaction");

async function setEventTypeCheck(
  run: (sql: string) => Promise<unknown>,
  types: readonly string[],
): Promise<void> {
  await run(`
    ALTER TABLE "${METRIC_EVENT_TABLE}" DROP CONSTRAINT IF EXISTS "MetricEvent_eventType_check";
    ALTER TABLE "${METRIC_EVENT_TABLE}"
      ADD CONSTRAINT "MetricEvent_eventType_check" CHECK ("eventType" IN (${sqlList(types)}));
    ALTER TABLE "MetricSummary" DROP CONSTRAINT IF EXISTS "MetricSummary_eventType_check";
    ALTER TABLE "MetricSummary"
      ADD CONSTRAINT "MetricSummary_eventType_check" CHECK ("eventType" IN (${sqlList(types)}));
  `);
}

export const migration: Migration = {
  name: "025-metric-post-interaction",
  async up(run) {
    await setEventTypeCheck(run, METRIC_EVENT_TYPES);
  },

  async down(run) {
    await setEventTypeCheck(run, WITHOUT_INTERACTION);
  },
};
