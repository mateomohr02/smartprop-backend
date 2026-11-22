import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MetricsPanelWorld } from "../../test-utils/metrics-panel-world.js";
import { startMetricsPerfWorld } from "../../test-utils/metrics-perf-world.js";

/**
 * Latencia de las lecturas del panel en tiempo real (D3): p95 < 300 ms con el volumen de `metrics-perf-world` y en el peor
 * caso (cron caido, rango de 366 dias: el tope de 7 dias abiertos acota el costo). `pnpm test:perf`. NO corre en el gate de
 * integracion (el tiempo de pared no es confiable con decenas de bases en paralelo): se ejecuta en el gate de carga de M11,
 * junto con k6 (ver `docs/desarrollo/estrategia-pruebas.md`).
 */
describe("metricas en tiempo real: latencia (p95 < 300 ms)", () => {
  let w: MetricsPanelWorld;
  let postId: string;

  beforeAll(async () => {
    ({ w, postId } = await startMetricsPerfWorld());
  }, 300_000);
  afterAll(async () => {
    await w?.close();
  });

  it("p95 de GET /metrics/overview (30 dias, con el dia en curso en vivo) < 300 ms", async () => {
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
  });

  it("p95 de GET /metrics/traffic (30 dias, con el dia en curso en vivo) < 300 ms", async () => {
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
  });

  it("p95 de GET /listings (pagina del panel con Visitas 30d en vivo) < 300 ms", async () => {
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
  });

  it("p95 de GET /metrics/posts (30 dias, con el dia en curso en vivo) < 300 ms", async () => {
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
    console.info(`posts 30d en vivo: p50=${samples[20]!.toFixed(0)} ms, p95=${p95.toFixed(0)} ms`);
    expect(p95).toBeLessThan(300);
  });

  it("peor caso (cron caido, sin ningun marcador, rango de 366 dias): el tope de 7 dias abiertos acota el costo; p95 < 300 ms en overview, traffic, listados y notas", async () => {
    await w.q(
      `DELETE FROM "MetricSummary"; DELETE FROM "MetricSummaryDay"; DELETE FROM "SearchSummary"`,
    );
    const range = "from=2025-11-15&to=2026-11-14"; // 366 dias, casi todos sin crudo
    const paths = {
      overview: `/api/v1/metrics/overview?${range}&granularity=month`,
      traffic: `/api/v1/metrics/traffic?${range}&groupBy=channel,device`,
      listings: "/api/v1/listings?pageSize=50",
      posts: `/api/v1/metrics/posts?${range}`,
      unmet: `/api/v1/metrics/searches/unmet?${range}`,
    };
    for (const [name, path] of Object.entries(paths)) {
      const samples: number[] = [];
      for (let i = 0; i < 40; i += 1) {
        const started = performance.now();
        const res = await w.get("ownerA", path);
        samples.push(performance.now() - started);
        expect(res.status, name).toBe(200);
        // Hay 14 dias con crudo y solo 7 se calculan: avisa (el listado no lleva el campo).
        if (i === 0 && name !== "listings") {
          expect(res.body.data.range.hasPendingDays, name).toBe(true);
        }
      }
      samples.sort((x, y) => x - y);
      const p95 = samples[Math.floor(samples.length * 0.95) - 1]!;
      console.info(
        `peor caso 366d ${name}: p50=${samples[20]!.toFixed(0)} ms, p95=${p95.toFixed(0)} ms`,
      );
      expect(p95, name).toBeLessThan(300);
    }
  }, 120_000);
});
