import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withSummarySource } from "../../src/db/repositories/metric-aggregate.sql.js";
import { withTenantContext, requireContext } from "../../src/shared/tenancy/index.js";
import {
  startMetricsPanelWorld,
  type MetricsPanelWorld,
} from "../../test-utils/metrics-panel-world.js";

const CORDOBA = "America/Argentina/Cordoba";
const NOW = "2026-11-14T12:00:00Z"; // 09:00 del 14 en Cordoba

// La latencia (p95 < 300 ms) depende de la maquina: dentro de `pnpm test:integration` corren decenas de bases en paralelo y
// el tiempo de pared no es confiable. Se mide con `METRICS_PERF=1` (y en k6); el plan de EXPLAIN, que es determinista, siempre corre.
const PERF = process.env.METRICS_PERF === "1";

/**
 * Costo del panel en vivo (D3: ~750.000 eventos/mes con 50 tenants = ~25.000 por dia entre todos). Siembra el doble de
 * ese volumen por dia en OTRO tenant (el peor caso para un indice por tenant) y 1.500 eventos/dia en A (3 veces el
 * promedio por tenant), 14 dias. Verifica con EXPLAIN que la consulta en vivo toca solo las particiones de los dias
 * abiertos y usa un indice que empieza por el tenant; y que el p95 del endpoint cumple el objetivo (< 300 ms).
 */
describe("metricas en tiempo real: plan y costo", () => {
  let w: MetricsPanelWorld;
  let postId: string;

  beforeAll(async () => {
    w = await startMetricsPanelWorld({
      partitions: { from: "2026-11-01", to: "2026-11-20" },
      // La prueba mide latencia con decenas de pedidos seguidos: sin el tope de lecturas por minuto.
      metrics: { readPerUserPerMinute: 100_000, readPerTenantPerMinute: 100_000 },
    });
    await w.setTimezone("a", CORDOBA);
    await w.clearMetrics();
    const seed = (tenantId: string, perDay: number) =>
      w.q(
        `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","pageType","device","locale","visitorDayHash",
           "channel","occurredAt")
         SELECT gen_random_uuid(), $1::uuid, d::date, 'page_view', 'home', 'mobile', 'es',
                encode(sha256((d::text || n::text)::bytea), 'hex'),
                CASE WHEN n % 3 = 0 THEN 'direct' ELSE NULL END,
                d + (n::double precision / $2::double precision) * interval '23 hours'
         FROM generate_series('2026-11-01'::date, '2026-11-14'::date, interval '1 day') AS d,
              generate_series(1, $2::int) AS n`,
        [tenantId, perDay],
      );
    await seed(w.tenantId.a, 1_500);
    await seed(w.tenantId.b, 50_000);
    // Visitas a la publicacion y vistas de una nota de A (500 por dia, 14 dias): las leen el listado y las metricas por nota.
    const [post] = await w.q<{ id: string }>(
      `INSERT INTO "Post" ("tenantId") VALUES ($1) RETURNING "id"`,
      [w.tenantId.a],
    );
    await w.q(
      `INSERT INTO "PostTranslation" ("postId","tenantId","locale","slug","title","contentJson")
       VALUES ($1,$2,'es','nota-perf','Nota perf','{"type":"doc","content":[{"type":"paragraph"}]}'::jsonb)`,
      [post!.id, w.tenantId.a],
    );
    await w.q(`UPDATE "Post" SET "status" = 'published', "publishedAt" = now() WHERE "id" = $1`, [
      post!.id,
    ]);
    postId = post!.id;
    await w.q(
      `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","pageType","listingId","postId","device","locale",
         "visitorDayHash","occurredAt")
       SELECT gen_random_uuid(), $1::uuid, d::date, t.type, t.page, CASE WHEN t.type = 'property_view' THEN $2::uuid END,
              CASE WHEN t.type = 'post_view' THEN $3::uuid END, 'mobile', 'es',
              encode(sha256((t.type || d::text || n::text)::bytea), 'hex'),
              d + (n::double precision / 500) * interval '23 hours'
       FROM generate_series('2026-11-01'::date, '2026-11-14'::date, interval '1 day') AS d,
            generate_series(1, 500) AS n,
            (VALUES ('property_view', 'property_detail'), ('post_view', 'post_detail')) AS t(type, page)`,
      [w.tenantId.a, w.h.seed.a.listingId, postId],
    );
    await w.q(`ANALYZE "MetricEvent"`);
    // Operacion normal: el cron ya resumio hasta ayer; solo el dia en curso (14) se calcula en vivo.
    await w.summarize(NOW);
    w.features.add("metrics.segmented");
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

  it.skipIf(!PERF)(
    "p95 de GET /metrics/overview (30 dias, con el dia en curso en vivo) < 300 ms",
    async () => {
      const samples: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        const started = performance.now();
        const res = await w.get("ownerA", "/api/v1/metrics/overview?preset=last_30_days");
        samples.push(performance.now() - started);
        expect(res.status).toBe(200);
        expect(res.body.data.totals.pageViews).toBeGreaterThan(0);
      }
      samples.sort((a, b) => a - b);
      const p95 = samples[Math.floor(samples.length * 0.95) - 1]!;
      console.info(
        `overview 30d en vivo: p50=${samples[20]!.toFixed(0)} ms, p95=${p95.toFixed(0)} ms, max=${samples.at(-1)!.toFixed(0)} ms`,
      );
      expect(p95).toBeLessThan(300);
    },
  );

  it.skipIf(!PERF)(
    "p95 de GET /metrics/traffic (30 dias, con el dia en curso en vivo) < 300 ms",
    async () => {
      const samples: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        const started = performance.now();
        const res = await w.get(
          "ownerA",
          "/api/v1/metrics/traffic?preset=last_30_days&groupBy=channel,device",
        );
        samples.push(performance.now() - started);
        expect(res.status).toBe(200);
      }
      samples.sort((a, b) => a - b);
      const p95 = samples[Math.floor(samples.length * 0.95) - 1]!;
      console.info(
        `traffic 30d en vivo: p50=${samples[20]!.toFixed(0)} ms, p95=${p95.toFixed(0)} ms`,
      );
      expect(p95).toBeLessThan(300);
    },
  );

  it.skipIf(!PERF)(
    "p95 de GET /listings (pagina del panel con Visitas 30d en vivo) < 300 ms",
    async () => {
      const samples: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        const started = performance.now();
        const res = await w.get("ownerA", "/api/v1/listings?pageSize=50");
        samples.push(performance.now() - started);
        expect(res.status).toBe(200);
        if (i === 0) {
          const mine = (res.body.data.items as Array<{ id: string; visits30d: number }>).find(
            (item) => item.id === w.h.seed.a.listingId,
          );
          expect(mine?.visits30d).toBeGreaterThan(0);
        }
      }
      samples.sort((a, b) => a - b);
      const p95 = samples[Math.floor(samples.length * 0.95) - 1]!;
      console.info(
        `listings 30d en vivo: p50=${samples[20]!.toFixed(0)} ms, p95=${p95.toFixed(0)} ms`,
      );
      expect(p95).toBeLessThan(300);
    },
  );

  it.skipIf(!PERF)(
    "p95 de GET /metrics/posts (30 dias, con el dia en curso en vivo) < 300 ms",
    async () => {
      const samples: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        const started = performance.now();
        const res = await w.get("ownerA", "/api/v1/metrics/posts?preset=last_30_days");
        samples.push(performance.now() - started);
        expect(res.status).toBe(200);
        if (i === 0) expect(res.body.data.items[0].postId).toBe(postId);
      }
      samples.sort((a, b) => a - b);
      const p95 = samples[Math.floor(samples.length * 0.95) - 1]!;
      console.info(
        `posts 30d en vivo: p50=${samples[20]!.toFixed(0)} ms, p95=${p95.toFixed(0)} ms`,
      );
      expect(p95).toBeLessThan(300);
    },
  );

  it("peor caso (cron caido): 14 dias abiertos a la vez siguen respondiendo sin error (referencia, sin umbral)", async () => {
    await w.q(
      `DELETE FROM "MetricSummary"; DELETE FROM "MetricSummaryDay"; DELETE FROM "SearchSummary"`,
    );
    const samples: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const started = performance.now();
      const res = await w.get("ownerA", "/api/v1/metrics/overview?preset=last_30_days");
      samples.push(performance.now() - started);
      expect(res.status).toBe(200);
    }
    samples.sort((a, b) => a - b);
    console.info(
      `overview 30d con 14 dias en vivo (cron caido): p50=${samples[5]!.toFixed(0)} ms, max=${samples.at(-1)!.toFixed(0)} ms`,
    );
  });
});
