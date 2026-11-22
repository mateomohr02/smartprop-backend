import { startMetricsPanelWorld, type MetricsPanelWorld } from "./metrics-panel-world.js";

const CORDOBA = "America/Argentina/Cordoba";
const NOW = "2026-11-14T12:00:00Z"; // 09:00 del 14 en Cordoba

/**
 * Mundo del costo del panel en vivo (D3: ~750.000 eventos/mes con 50 tenants = ~25.000 por dia entre todos). Siembra el
 * doble de ese volumen por dia en OTRO tenant (el peor caso para un indice por tenant) y 1.500 eventos/dia en A (3 veces el
 * promedio por tenant), 14 dias, mas 500 visitas a la publicacion y 500 vistas de una nota por dia. Sin tope de lecturas
 * por minuto (las pruebas miden decenas de pedidos seguidos). El cron ya resumio hasta ayer: solo el 14 queda en vivo.
 */
export async function startMetricsPerfWorld(): Promise<{ w: MetricsPanelWorld; postId: string }> {
  let postId = "";
  const w = await startMetricsPanelWorld({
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
  return { w, postId };
}
