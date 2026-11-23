import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  startMetricsPanelWorld,
  type MetricsPanelWorld,
} from "../../test-utils/metrics-panel-world.js";
import { startPublicSiteWorld, type PublicSiteWorld } from "../../test-utils/public-site-world.js";

/**
 * Latencia de D41 (orden `popular` del listado publico) y de D40 (orden y filtros por agregados del panel) con volumen
 * plausible: p95 < 300 ms. `pnpm test:perf` (NO corre en el gate de integracion: el tiempo de pared no es confiable con
 * decenas de bases en paralelo). Un tenant chico con cientos de publicaciones y otro grande con miles al lado (el peor caso
 * para un indice por tenant).
 */

const p95 = (samples: number[]): number => {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]!;
};
const median = (samples: number[]): number =>
  [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;

async function measure(run: () => Promise<{ status: number }>, n = 40): Promise<number[]> {
  const samples: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const started = performance.now();
    const res = await run();
    samples.push(performance.now() - started);
    expect(res.status).toBe(200);
  }
  return samples;
}

type Q = (sql: string, params?: unknown[]) => Promise<unknown>;

/** Publicaciones `published` en bloque (10% destacadas) con su traduccion, por SQL de conjunto. */
async function bulkListings(
  q: Q,
  tenantId: string,
  propertyTypeId: string,
  count: number,
  prefix: string,
): Promise<void> {
  await q(
    `INSERT INTO "Property" ("tenantId","propertyTypeId","address","lat","lng")
     SELECT $1::uuid, $2::uuid, $3 || ' calle ' || n, -32.0, -60.3 FROM generate_series(1, $4::int) n`,
    [tenantId, propertyTypeId, prefix, count],
  );
  await q(
    `INSERT INTO "Listing" ("tenantId","propertyId","operation","status","priceAmount","priceCurrency","isFeatured")
     SELECT p."tenantId", p."id", 'sale', 'draft', 5000000 + (row_number() OVER ())::int * 1000, 'USD',
            (row_number() OVER ()) % 10 = 0
     FROM "Property" p WHERE p."tenantId" = $1::uuid AND p."address" LIKE $2 || ' calle %'`,
    [tenantId, prefix],
  );
  await q(
    `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title","description","status")
     SELECT l."tenantId", l."id", 'es', $2 || '-' || substr(l."id"::text, 1, 12), 'Casa ' || $2 || ' ' || substr(l."id"::text, 1, 6),
            'Descripcion de prueba.', 'draft'
     FROM "Listing" l JOIN "Property" p ON p."id" = l."propertyId" AND p."tenantId" = l."tenantId"
     WHERE l."tenantId" = $1::uuid AND p."address" LIKE $2 || ' calle %'`,
    [tenantId, prefix],
  );
  await q(
    `UPDATE "Listing" l SET "status" = 'published', "publishedAt" = now() - (random() * interval '200 days')
     FROM "Property" p WHERE p."id" = l."propertyId" AND l."tenantId" = $1::uuid AND p."address" LIKE $2 || ' calle %'`,
    [tenantId, prefix],
  );
}

/** Resumen de 29 dias (marcadores incluidos) con dos filas por publicacion y dia, y `live` eventos crudos hoy. */
async function bulkViews(
  q: Q,
  tenantId: string,
  from: string,
  to: string,
  live: number,
  liveDay: string,
): Promise<void> {
  await q(
    `INSERT INTO "MetricSummaryDay" ("tenantId","day","timezone","windowStart","windowEnd","events","searches","uniqueVisitors")
     SELECT $1::uuid, d::date, 'America/Argentina/Cordoba', d + interval '3 hours', d + interval '27 hours', 0, 0, 0
     FROM generate_series($2::date, $3::date, interval '1 day') d ON CONFLICT DO NOTHING`,
    [tenantId, from, to],
  );
  await q(
    `INSERT INTO "MetricSummary" ("tenantId","day","eventType","pageType","entityId","channel","count","uniqueVisitors","entries")
     SELECT l."tenantId", d::date, 'property_view', 'listing', l."id", c.channel, 1 + (abs(hashtext(l."id"::text || d::text)) % 20), 0, 0
     FROM "Listing" l, generate_series($2::date, $3::date, interval '1 day') d,
          (VALUES (NULL::text), ('direct')) AS c(channel)
     WHERE l."tenantId" = $1::uuid`,
    [tenantId, from, to],
  );
  await q(
    `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","pageType","listingId","device","locale","visitorDayHash","occurredAt")
     SELECT gen_random_uuid(), $1::uuid, $3::date, 'property_view', 'listing', ids[1 + (n % cardinality(ids))], 'mobile', 'es',
            encode(sha256((n::text)::bytea), 'hex'), $3::date + interval '12 hours' + n * interval '1 second'
     FROM (SELECT array_agg("id") AS ids FROM "Listing" WHERE "tenantId" = $1::uuid) s, generate_series(1, $2::int) n`,
    [tenantId, live, liveDay],
  );
  await q(`ANALYZE "MetricSummary"`);
  await q(`ANALYZE "MetricEvent"`);
  await q(`ANALYZE "Listing"`);
}

describe("D41 · GET /public/listings?sort=popular: p95 < 300 ms", () => {
  let w: PublicSiteWorld;
  beforeAll(async () => {
    w = await startPublicSiteWorld({ metricPartitions: { from: "2026-11-01", to: "2026-11-30" } });
    const q: Q = (sql, params) => w.migrator.query(sql, params);
    await w.migrator.query(`UPDATE "Listing" SET "status" = 'paused' WHERE "status" = 'published'`);
    const type = w.h.seed.catalog.propertyTypeId;
    await bulkListings(q, w.tenantId.a, type, 800, "pa");
    await bulkListings(q, w.tenantId.b, type, 3_000, "pb");
    // Hoy (11/11) es el dia en vivo; el resumen llega hasta el 10/11 (29 dias) y el 11/11 son eventos crudos.
    await bulkViews(q, w.tenantId.a, "2026-10-13", "2026-11-10", 5_000, "2026-11-11");
    await bulkViews(q, w.tenantId.b, "2026-10-13", "2026-11-10", 20_000, "2026-11-11");
  }, 600_000);
  afterAll(async () => {
    await w?.close();
  });

  const list = (query: string) => () => w.get(`/api/v1/public/listings?${query}`, { tenant: "a" });

  it("popular (pagina de 24) con 800 publicaciones, 46.000 filas de resumen y 5.000 vistas en vivo", async () => {
    const samples = await measure(list("sort=popular&pageSize=24"));
    console.info(
      `D41 popular: p50=${median(samples).toFixed(0)} ms, p95=${p95(samples).toFixed(0)} ms`,
    );
    expect(p95(samples)).toBeLessThan(300);
  });

  it("popular con filtro de moneda y pagina 5", async () => {
    const samples = await measure(list("sort=popular&pageSize=24&page=5&currency=USD"));
    console.info(
      `D41 popular filtrado: p50=${median(samples).toFixed(0)} ms, p95=${p95(samples).toFixed(0)} ms`,
    );
    expect(p95(samples)).toBeLessThan(300);
  });

  it("recientes con destacadas primero (referencia: no necesita la union de popularidad)", async () => {
    const samples = await measure(list("sort=recent&pageSize=24"));
    console.info(
      `D41 recientes: p50=${median(samples).toFixed(0)} ms, p95=${p95(samples).toFixed(0)} ms`,
    );
    expect(p95(samples)).toBeLessThan(300);
  });
});

describe("D40 · GET /listings (panel): orden y filtros por agregados, p95 < 300 ms", () => {
  let w: MetricsPanelWorld;
  beforeAll(async () => {
    w = await startMetricsPanelWorld({
      partitions: { from: "2026-11-01", to: "2026-11-30" },
      metrics: { readPerUserPerMinute: 100_000, readPerTenantPerMinute: 100_000 },
    });
    w.h.clock.set("2026-11-14T12:00:00Z");
    const q: Q = (sql, params) => w.q(sql, params);
    const type = w.h.seed.catalog.propertyTypeId;
    await bulkListings(q, w.tenantId.a, type, 2_000, "qa");
    await bulkListings(q, w.tenantId.b, type, 6_000, "qb");
    await bulkViews(q, w.tenantId.a, "2026-10-16", "2026-11-13", 5_000, "2026-11-14");
    await bulkViews(q, w.tenantId.b, "2026-10-16", "2026-11-13", 20_000, "2026-11-14");
    // 10.000 leads repartidos entre las publicaciones de A (y 30.000 en B).
    for (const [tenant, n] of [
      [w.tenantId.a, 10_000],
      [w.tenantId.b, 30_000],
    ] as const) {
      await q(
        `INSERT INTO "Contact" ("tenantId","name","emailNorm")
         SELECT $1::uuid, 'Contacto ' || n, 'c' || n || '-' || substr($1::text, 1, 6) || '@example.com' FROM generate_series(1, $2::int) n`,
        [tenant, n],
      );
      await q(
        `INSERT INTO "Lead" ("tenantId","contactId","listingId","source")
         SELECT $1::uuid, c."id", ids[1 + (row_number() OVER ())::int % cardinality(ids)], 'form'
         FROM "Contact" c, (SELECT array_agg("id") AS ids FROM "Listing" WHERE "tenantId" = $1::uuid) s
         WHERE c."tenantId" = $1::uuid
         ON CONFLICT DO NOTHING`,
        [tenant],
      );
    }
    await q(`ANALYZE "Lead"`);
  }, 900_000);
  afterAll(async () => {
    await w?.close();
  });

  const panel = (query: string) => () => w.get("ownerA", `/api/v1/listings?${query}`);

  it.each([
    ["sin orden ni filtros (referencia)", "pageSize=50"],
    ["orden por visits30d", "sort=visits30d:desc&pageSize=50"],
    ["orden por leadCount", "sort=leadCount:desc&pageSize=50"],
    [
      "filtro por visits30d y leadCount",
      "f.visits30d=between:200,&f.leadCount=between:3,&pageSize=50",
    ],
    [
      "orden por varias columnas con agregados",
      "sort=leadCount:desc,visits30d:desc,title:asc&pageSize=50&page=3",
    ],
    [
      "filtro de texto + estado + dias en el mercado",
      "f.title=contains:casa&f.status=in:published&f.daysOnMarket=between:10,&pageSize=50",
    ],
  ])("%s", async (_name, query) => {
    const samples = await measure(panel(query));
    console.info(
      `D40 ${_name}: p50=${median(samples).toFixed(0)} ms, p95=${p95(samples).toFixed(0)} ms`,
    );
    expect(p95(samples)).toBeLessThan(300);
  });
});
