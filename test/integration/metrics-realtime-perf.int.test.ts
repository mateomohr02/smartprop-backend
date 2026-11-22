import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withSummarySource } from "../../src/db/repositories/metric-aggregate.sql.js";
import { withTenantContext, requireContext } from "../../src/shared/tenancy/index.js";
import type { MetricsPanelWorld } from "../../test-utils/metrics-panel-world.js";
import { startMetricsPerfWorld } from "../../test-utils/metrics-perf-world.js";

/**
 * Plan de la consulta en vivo (D3): con EXPLAIN verifica que toca solo las particiones de los dias abiertos y usa un indice
 * que empieza por el tenant, con otro tenant 30 veces mas grande en la misma tabla. Es determinista y corre en el gate de
 * integracion. La latencia (p95 < 300 ms) esta en `test/perf/` (`pnpm test:perf`): el tiempo de pared no es confiable
 * con decenas de bases en paralelo.
 */
describe("metricas en tiempo real: plan de la consulta en vivo", () => {
  let w: MetricsPanelWorld;

  beforeAll(async () => {
    ({ w } = await startMetricsPerfWorld());
  }, 300_000);
  afterAll(async () => {
    await w?.close();
  });

  it("EXPLAIN: toca solo las particiones de los dias abiertos y usa un indice por tenant y tiempo", async () => {
    const open = [
      {
        day: "2026-11-14",
        windowStart: new Date("2026-11-14T03:00:00Z"),
        windowEnd: new Date("2026-11-15T03:00:00Z"),
      },
    ];
    const plan = await withTenantContext(w.h.sequelize, w.tenantId.a, async () => {
      const bind: unknown[] = [w.tenantId.a, "2026-10-16", "2026-11-14"];
      const head = withSummarySource(open, bind);
      const [rows] = await w.h.sequelize.query(
        `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF, SUMMARY ON)
         ${head}SELECT "day"::text AS "day", sum("count")::float8 AS "pageViews" FROM "ms"
         WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date AND "eventType" = 'page_view'
         GROUP BY "day"`,
        { bind, transaction: requireContext().transaction },
      );
      return (rows as Array<{ "QUERY PLAN": string }>).map((row) => row["QUERY PLAN"]).join("\n");
    });
    console.info(`\n--- EXPLAIN (2 dias abiertos, A: 1.500/dia, B: 50.000/dia) ---\n${plan}\n---`);
    // Solo las particiones de los dias UTC que toca la ventana abierta (14 y 15: Cordoba va 3 h detras de UTC).
    const partitions = new Set(plan.match(/MetricEvent_\d{8}\b/g) ?? []);
    expect([...partitions].sort()).toEqual(["MetricEvent_20261114", "MetricEvent_20261115"]);
    // Un indice que empieza por el tenant (y sigue por tiempo) en la particion con datos (la del 15, vacia, puede ser Seq Scan de 0 filas).
    expect(plan).toMatch(/Index Scan using "MetricEvent_20261114_tenantId_\w+_idx"/);
  });
});
