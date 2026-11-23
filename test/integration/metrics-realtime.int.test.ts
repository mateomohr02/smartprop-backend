import { randomUUID } from "node:crypto";
import {
  MetricsListingFunnelDtoSchema,
  MetricsOverviewDtoSchema,
  MetricsTrafficDtoSchema,
  UnmetDemandDtoSchema,
} from "@smartprop/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createErrorLogService } from "../../src/shared/errorlog/index.js";
import { summarizeMetrics } from "../../src/worker/jobs/summarize-metrics.js";
import {
  startMetricsPanelWorld,
  type MetricsPanelWorld,
} from "../../test-utils/metrics-panel-world.js";

const CORDOBA = "America/Argentina/Cordoba"; // UTC-3, sin horario de verano
const NOW = "2026-11-14T12:00:00Z"; // 09:00 del 14 en Cordoba
const ALL = ["metrics.segmented", "metrics.funnel", "search.unmet.full"];

/**
 * Metricas en TIEMPO REAL (D3: el crudo "sirve para el hoy en vivo"). Los dias del rango sin marcador de resumen
 * (el dia en curso y, hasta el cron de las 03:00 locales, el de ayer) se agregan en vivo del crudo con la MISMA regla del
 * resumen nocturno y se combinan con los dias ya resumidos. Postgres real con RLS, dos tenants, el job de resumen real y la
 * ingesta real firmada. MET-06: vivo(dia) == resumen(dia) para el mismo crudo.
 */
describe("metricas en tiempo real (D3, MET-06)", () => {
  let w: MetricsPanelWorld;
  let listingA: string;

  beforeAll(async () => {
    w = await startMetricsPanelWorld({ partitions: { from: "2026-10-10", to: "2026-11-20" } });
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.clearMetrics();
    await w.q(`DELETE FROM "Lead"`);
    await w.q(`DELETE FROM "Contact"`);
    await w.setTimezone("a", CORDOBA);
    await w.setTimezone("b", CORDOBA);
    w.features.clear();
    ALL.forEach((key) => w.features.add(key));
    w.h.clock.set(NOW);
    listingA = w.h.seed.a.listingId;
  });

  const data = <T>(res: { body: { data: T } }): T => res.body.data;
  const overview = async (query: string, user: "ownerA" | "ownerB" = "ownerA") =>
    MetricsOverviewDtoSchema.parse(data(await w.get(user, `/api/v1/metrics/overview?${query}`)));
  const pageView = { type: "page_view", pageType: "home", locale: "es" };

  it("un evento ingerido aparece en overview en el mismo segundo, sin esperar al cron", async () => {
    expect((await w.ingest("a", [pageView], "203.0.113.11")).status).toBe(204);
    const first = await overview("preset=last_7_days");
    expect(first.totals).toMatchObject({ pageViews: 1, uniqueVisitors: 1 });
    expect(first.series.at(-1)).toMatchObject({ period: "2026-11-14", pageViews: 1 });

    expect((await w.ingest("a", [pageView], "203.0.113.12")).status).toBe(204);
    expect((await w.ingest("a", [pageView], "203.0.113.11")).status).toBe(204); // mismo visitante, duplicado: se descarta
    const second = await overview("preset=last_7_days");
    expect(second.totals).toMatchObject({ pageViews: 2, uniqueVisitors: 2 });

    // El cron todavia no corrio: ningun marcador, y aun asi el panel ya lo muestra.
    const markers = await w.q(`SELECT 1 FROM "MetricSummaryDay" WHERE "tenantId" = $1`, [
      w.tenantId.a,
    ]);
    expect(markers).toHaveLength(0);
    // Los demas endpoints tambien: trafico segmentado y mas vistas.
    const traffic = MetricsTrafficDtoSchema.parse(
      data(await w.get("ownerA", "/api/v1/metrics/traffic?preset=last_7_days&groupBy=pageType")),
    );
    expect(traffic.rows[0]).toMatchObject({ dimensions: { pageType: "home" }, pageViews: 2 });
  });

  it("dias resumidos y dia abierto se combinan; el unico por dia se cuenta por dia (un visitante que vuelve cuenta en cada dia)", async () => {
    await w.event("a", "2026-11-10T12:00:00Z", { visitor: "ana" });
    await w.event("a", "2026-11-10T13:00:00Z", { visitor: "beto" });
    await w.event("a", "2026-11-11T12:00:00Z", { visitor: "ana" });
    await w.summarize(NOW); // resume hasta el 13
    await w.event("a", "2026-11-14T13:00:00Z", { visitor: "ana" }); // hoy, sin resumir
    await w.event("a", "2026-11-14T14:00:00Z", { visitor: "ana", pageType: "listing" });
    await w.event("a", "2026-11-14T14:30:00Z", { visitor: "caro" });

    const dto = await overview("from=2026-11-10&to=2026-11-14");
    expect(dto.series).toEqual([
      { period: "2026-11-10", visits: 2, pageViews: 2, uniqueVisitors: 2, leads: 0 },
      { period: "2026-11-11", visits: 1, pageViews: 1, uniqueVisitors: 1, leads: 0 },
      { period: "2026-11-12", visits: 0, pageViews: 0, uniqueVisitors: 0, leads: 0 },
      { period: "2026-11-13", visits: 0, pageViews: 0, uniqueVisitors: 0, leads: 0 },
      { period: "2026-11-14", visits: 3, pageViews: 3, uniqueVisitors: 2, leads: 0 },
    ]);
    expect(dto.totals).toEqual({ visits: 6, pageViews: 6, uniqueVisitors: 5, leads: 0 });
    // Un rango solo de dias resumidos no cambia: no mira el crudo.
    expect((await overview("from=2026-11-10&to=2026-11-11")).totals.pageViews).toBe(3);
  });

  it("el corte de dia es el de Tenant.timezone y el Clock: a las 02:59Z es el 14 en Cordoba, a las 03:00Z ya es el 15", async () => {
    await w.event("a", "2026-11-15T02:59:00Z", { visitor: "ana" });
    await w.event("a", "2026-11-15T03:00:00Z", { visitor: "beto" });
    w.h.clock.set("2026-11-15T03:30:00Z");
    const dto = await overview("preset=last_7_days");
    expect(dto.range.to).toBe("2026-11-15");
    expect(dto.series.find((p) => p.period === "2026-11-14")).toMatchObject({ pageViews: 1 });
    expect(dto.series.find((p) => p.period === "2026-11-15")).toMatchObject({ pageViews: 1 });
    // Con el reloj antes de la medianoche local, el 15 todavia no es "hoy" (el rango no lo incluye).
    w.h.clock.set("2026-11-15T02:59:30Z");
    expect((await overview("preset=last_7_days")).range.to).toBe("2026-11-14");
  });

  it("antes de las 03:00 locales el dia de ayer sigue visible (sin marcador) y el cron lo resume sin que el numero salte", async () => {
    await w.event("a", "2026-11-14T15:00:00Z", { visitor: "ana" });
    await w.event("a", "2026-11-14T16:00:00Z", { visitor: "beto" });
    w.h.clock.set("2026-11-15T05:00:00Z"); // 02:00 del 15 en Cordoba
    const before = await overview("from=2026-11-14&to=2026-11-15");
    expect(before.series[0]).toMatchObject({
      period: "2026-11-14",
      pageViews: 2,
      uniqueVisitors: 2,
    });
    await w.summarize("2026-11-15T05:00:00Z"); // todavia no vence: nada que resumir
    expect(
      await w.q(`SELECT 1 FROM "MetricSummaryDay" WHERE "tenantId" = $1`, [w.tenantId.a]),
    ).toHaveLength(0);
    expect(await overview("from=2026-11-14&to=2026-11-15")).toEqual(before);
    await w.summarize("2026-11-15T06:30:00Z"); // 03:30 locales: vencio
    expect(
      await w.q(`SELECT 1 FROM "MetricSummaryDay" WHERE "tenantId" = $1`, [w.tenantId.a]),
    ).toHaveLength(1);
    expect(await overview("from=2026-11-14&to=2026-11-15")).toEqual(before);
  });

  describe("tope de dias abiertos (cron caido): solo los 7 mas recientes en vivo", () => {
    /** 1 visita por dia desde el 16/10 hasta hoy (14/11): 30 dias sin ningun resumen. */
    async function seedThirtyDays(): Promise<void> {
      for (let i = 0; i < 30; i += 1) {
        const day = new Date(Date.UTC(2026, 9, 16 + i, 15, 0, 0)).toISOString();
        await w.event("a", day, { visitor: `v${String(i)}` });
      }
    }

    it("con 30 dias sin resumir cuenta solo los 7 mas recientes y avisa que hay dias pendientes en overview, traffic, embudo y demanda", async () => {
      await seedThirtyDays();
      const dto = await overview("preset=last_30_days");
      expect(dto.range.hasPendingDays).toBe(true);
      expect(dto.totals.pageViews).toBe(7);
      expect(dto.series.filter((p) => p.pageViews > 0).map((p) => p.period)).toEqual([
        "2026-11-08",
        "2026-11-09",
        "2026-11-10",
        "2026-11-11",
        "2026-11-12",
        "2026-11-13",
        "2026-11-14",
      ]);
      for (const path of [
        "/api/v1/metrics/traffic?preset=last_30_days&groupBy=channel",
        `/api/v1/metrics/listings/${listingA}/funnel?preset=last_30_days`,
        "/api/v1/metrics/searches/unmet?preset=last_30_days",
      ]) {
        const res = await w.get("ownerA", path);
        expect(res.status, path).toBe(200);
        expect(res.body.data.range.hasPendingDays, path).toBe(true);
      }
    });

    it("un rango dentro del tope no avisa; el mismo rango con dias resumidos antes tampoco; y B no cambia", async () => {
      await seedThirtyDays();
      const week = await overview("preset=last_7_days");
      expect(week.range).not.toHaveProperty("hasPendingDays");
      expect(week.totals.pageViews).toBe(7);
      expect(
        (await w.get("ownerB", "/api/v1/metrics/overview?preset=last_30_days")).body.data.range,
      ).not.toHaveProperty("hasPendingDays");
    });

    it("el aviso depende solo del crudo del propio tenant: el atraso de B no marca los datos de A (y un tenant sin datos no avisa)", async () => {
      for (let i = 0; i < 30; i += 1) {
        const at = new Date(Date.UTC(2026, 9, 16 + i, 15, 0, 0)).toISOString();
        await w.event("b", at, { visitor: `b${String(i)}` });
      }
      expect((await overview("preset=last_30_days", "ownerB")).range.hasPendingDays).toBe(true);
      const a = await overview("preset=last_30_days", "ownerA");
      expect(a.range).not.toHaveProperty("hasPendingDays");
      expect(a.totals.pageViews).toBe(0);
    });

    it("al ponerse al dia el cron, los 30 dias salen completos (incluido el dia en curso en vivo) y el aviso desaparece", async () => {
      await seedThirtyDays();
      await w.summarize(NOW);
      const dto = await overview("preset=last_30_days");
      expect(dto.range).not.toHaveProperty("hasPendingDays");
      expect(dto.totals.pageViews).toBe(30);
    });

    it("el listado de propiedades y las notas tambien respetan el tope (solo los 7 dias mas recientes en vivo)", async () => {
      for (let i = 0; i < 30; i += 1) {
        const at = new Date(Date.UTC(2026, 9, 16 + i, 15, 0, 0)).toISOString();
        await w.event("a", at, {
          eventType: "property_view",
          pageType: "property_detail",
          listingId: listingA,
          visitor: `p${String(i)}`,
        });
      }
      const res = await w.get("ownerA", "/api/v1/listings?pageSize=100");
      const mine = (res.body.data.items as Array<{ id: string; visits30d: number }>).find(
        (item) => item.id === listingA,
      );
      expect(mine?.visits30d).toBe(7);
    });
  });

  describe("alerta de atraso del resumen (ErrorLog, solo tenantId)", () => {
    async function alerts(): Promise<Array<Record<string, unknown>>> {
      return w.q(
        `SELECT "errorType","source","route","tenantId","message" FROM "ErrorLog" WHERE "errorType" = 'MetricSummaryBacklog'`,
      );
    }
    const run = (at: string) => {
      w.h.clock.set(at);
      return summarizeMetrics(
        {
          sequelize: w.h.sequelize,
          errorLog: createErrorLogService({ sequelize: w.h.sequelize, clock: w.h.clock }),
        },
        w.h.clock,
        { tenantIds: [w.tenantId.a, w.tenantId.b] },
      );
    };

    it("mas de 2 dias vencidos sin resumir: una alerta de tipo fijo con el tenant, sin datos de la inmobiliaria; con el cron al dia, nada", async () => {
      await w.q(`DELETE FROM "ErrorLog" WHERE "errorType" = 'MetricSummaryBacklog'`);
      await w.event("a", "2026-11-10T15:00:00Z", { visitor: "ana" }); // vencidos: 10, 11, 12 y 13 (4 dias)
      await w.event("b", "2026-11-13T15:00:00Z", { visitor: "otro" }); // B: solo 1 dia vencido
      const first = await run(NOW);
      expect(first).toMatchObject({ tenantsWithBacklog: 1, tenantErrors: 0 });
      const rows = await alerts();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        errorType: "MetricSummaryBacklog",
        source: "api",
        route: "/worker:metrics-summary",
        tenantId: w.tenantId.a,
      });
      expect(JSON.stringify(rows)).not.toContain(w.tenantId.b);
      expect(String(rows[0]!.message)).not.toMatch(/ana|@|\d{4}-\d{2}-\d{2}/);
      // Ya al dia: la corrida siguiente no vuelve a alertar.
      expect(await run(NOW)).toMatchObject({ tenantsWithBacklog: 0 });
      expect(await alerts()).toHaveLength(1);
    });

    it("hasta 2 dias de atraso no alerta", async () => {
      await w.q(`DELETE FROM "ErrorLog" WHERE "errorType" = 'MetricSummaryBacklog'`);
      await w.event("a", "2026-11-12T15:00:00Z", { visitor: "ana" }); // vencidos: 12 y 13
      expect(await run(NOW)).toMatchObject({ tenantsWithBacklog: 0 });
      expect(await alerts()).toHaveLength(0);
    });
  });

  describe("MET-06: vivo == resumen", () => {
    /** Crudo variado de los dias 12 y 13 (incluye el limite de medianoche local) y busquedas sin resultados. */
    async function seedRaw(): Promise<void> {
      const entry = { channel: "organic_social", platform: "instagram", campaign: "bio_ig" };
      // 02:30Z del 13 = 23:30 del 12 en Cordoba; 03:00Z del 13 = 00:00 del 13.
      await w.event("a", "2026-11-13T02:30:00Z", { visitor: "ana", ...entry });
      await w.event("a", "2026-11-13T03:00:00Z", { visitor: "ana", pageType: "listing" });
      await w.event("a", "2026-11-13T03:00:00Z", { visitor: "beto", channel: "direct" });
      await w.event("a", "2026-11-13T12:00:00Z", {
        visitor: "caro",
        channel: "organic_search",
        platform: "google",
      });
      await w.event("a", "2026-11-13T12:05:00Z", {
        visitor: "dani",
        channel: "organic_search",
        platform: "google",
      });
      await w.event("a", "2026-11-13T12:10:00Z", {
        visitor: "eve",
        channel: "organic_search",
        platform: "google",
      });
      await w.event("a", "2026-11-13T13:00:00Z", {
        eventType: "property_view",
        pageType: "property_detail",
        listingId: listingA,
        visitor: "caro",
      });
      await w.event("a", "2026-11-13T13:01:00Z", {
        eventType: "property_view",
        pageType: "property_detail",
        listingId: listingA,
        visitor: "dani",
      });
      await w.event("a", "2026-11-13T13:05:00Z", {
        eventType: "whatsapp_click",
        pageType: "property_detail",
        listingId: listingA,
        visitor: "caro",
      });
      await w.event("a", "2026-11-13T14:00:00Z", {
        eventType: "section_view",
        pageType: "home",
        section: "hero",
        visitor: "eve",
      });
      await w.event("a", "2026-11-13T15:00:00Z", {
        eventType: "post_view",
        pageType: "post_detail",
        postId: randomUUID(),
        visitor: "eve",
      });
      // Otro tenant con datos propios: no debe entrar a nada de A.
      await w.event("b", "2026-11-13T12:00:00Z", { visitor: "otro", channel: "direct" });
      const [type] = await w.q<{ slug: string }>(
        `SELECT "slug" FROM "PropertyType" WHERE "id" = $1`,
        [w.h.seed.catalog.propertyTypeId],
      );
      const [locality] = await w.q<{ slug: string }>(
        `SELECT "slug" FROM "Locality" WHERE "id" = $1`,
        [w.w.geo.localityId],
      );
      for (let n = 0; n < 3; n += 1) {
        await w.search("a", "2026-11-13T16:00:00Z", {
          propertyType: type!.slug,
          locality: locality!.slug,
          currency: "USD",
          priceMax: 8_000_000,
          bedrooms: 2,
          resultCount: 0,
          visitor: `s${String(n)}`,
        });
      }
      await w.search("a", "2026-11-13T16:30:00Z", { resultCount: 4, visitor: "con-resultados" });
    }

    interface Snapshot {
      overview: unknown;
      overviewWeek: unknown;
      traffic: unknown[];
      funnel: unknown;
      unmet: unknown;
    }
    async function snapshot(range: string): Promise<Snapshot> {
      const get = async (path: string) => {
        const res = await w.get("ownerA", path);
        expect(res.status, path).toBe(200);
        return data(res);
      };
      const traffic: unknown[] = [];
      for (const groupBy of [
        "channel",
        "channel,platform",
        "campaign",
        "device",
        "pageType",
        "section",
        "country,device",
      ]) {
        traffic.push(
          MetricsTrafficDtoSchema.parse(
            await get(`/api/v1/metrics/traffic?${range}&groupBy=${groupBy}`),
          ),
        );
      }
      return {
        overview: MetricsOverviewDtoSchema.parse(await get(`/api/v1/metrics/overview?${range}`)),
        overviewWeek: MetricsOverviewDtoSchema.parse(
          await get(`/api/v1/metrics/overview?${range}&granularity=week`),
        ),
        traffic,
        funnel: MetricsListingFunnelDtoSchema.parse(
          await get(`/api/v1/metrics/listings/${listingA}/funnel?${range}`),
        ),
        unmet: UnmetDemandDtoSchema.parse(await get(`/api/v1/metrics/searches/unmet?${range}`)),
      };
    }

    it("el numero de cada endpoint del panel es el mismo antes y despues de que el cron resuma el dia", async () => {
      await seedRaw();
      // Dia 12 y 13 abiertos (el cron nunca corrio): todo en vivo.
      const live = await snapshot("from=2026-11-12&to=2026-11-14");
      expect(
        await w.q(`SELECT 1 FROM "MetricSummaryDay" WHERE "tenantId" = $1`, [w.tenantId.a]),
      ).toHaveLength(0);
      const liveOverview = live.overview as { totals: { pageViews: number } };
      expect(liveOverview.totals.pageViews).toBe(6);
      expect((live.unmet as { items: unknown[] }).items).toHaveLength(1);

      const run = await w.summarize(NOW);
      expect(run.daysSummarized).toBeGreaterThanOrEqual(2);
      expect(
        await w.q(`SELECT 1 FROM "MetricSummaryDay" WHERE "tenantId" = $1`, [w.tenantId.a]),
      ).not.toHaveLength(0);
      const summarized = await snapshot("from=2026-11-12&to=2026-11-14");
      expect(summarized).toEqual(live);
      // Y por dia (cada dia solo): el resumen escrito por el cron es lo que el vivo ya mostraba.
      expect(await snapshot("from=2026-11-13&to=2026-11-13")).toMatchObject({
        overview: { totals: { pageViews: 5 } }, // sin el de las 23:30 del 12
      });
    });

    it("los visitantes unicos del marcador (cron) son los mismos que mostraba el vivo", async () => {
      await seedRaw();
      const live = await overview("from=2026-11-12&to=2026-11-13");
      await w.summarize(NOW);
      const markers = await w.q<{ day: string; uniqueVisitors: number }>(
        `SELECT "day"::text AS "day", "uniqueVisitors" FROM "MetricSummaryDay" WHERE "tenantId" = $1 ORDER BY "day"`,
        [w.tenantId.a],
      );
      for (const point of live.series) {
        const marker = markers.find((row) => row.day === point.period);
        expect(marker?.uniqueVisitors ?? 0, point.period).toBe(point.uniqueVisitors);
      }
    });

    it("el panel en vivo de A no cuenta el crudo de B del mismo dia abierto", async () => {
      await seedRaw();
      const a = await overview("from=2026-11-13&to=2026-11-14", "ownerA");
      const b = await overview("from=2026-11-13&to=2026-11-14", "ownerB");
      expect(a.totals.pageViews).toBe(5); // desde el 13 local: sin el de las 23:30 del 12
      expect(b.totals.pageViews).toBe(1);
      const trafficB = MetricsTrafficDtoSchema.parse(
        data(
          await w.get(
            "ownerB",
            "/api/v1/metrics/traffic?from=2026-11-13&to=2026-11-14&groupBy=channel",
          ),
        ),
      );
      expect(JSON.stringify(trafficB)).not.toContain("bio_ig");
    });
  });
});
