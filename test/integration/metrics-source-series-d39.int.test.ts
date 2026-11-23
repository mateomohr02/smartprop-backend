import {
  MAX_SOURCE_SERIES,
  METRICS_FEATURES,
  MetricsListingDtoSchema,
  MetricsOverviewDtoSchema,
  apiSuccessSchema,
  type MetricsSourceSeries,
} from "@smartprop/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  startMetricsPanelWorld,
  type MetricsPanelWorld,
} from "../../test-utils/metrics-panel-world.js";

const CORDOBA = "America/Argentina/Cordoba"; // UTC-3
const NOW = "2026-11-23T15:00:00Z"; // 12:00 del lunes 23 en Cordoba
const Overview = apiSuccessSchema(MetricsOverviewDtoSchema);
const ListingMetrics = apiSuccessSchema(MetricsListingDtoSchema);

/** `{ periodo: { origen: visitas } }` para comparar sin depender del orden interno de las series. */
const table = (series: MetricsSourceSeries): Record<string, Record<string, number>> =>
  Object.fromEntries(
    series.map((point) => [
      point.period,
      Object.fromEntries(point.sources.map((s) => [s.source, s.count])),
    ]),
  );

/**
 * D39 · barras apiladas por origen: `seriesBySource` (Inicio y Metricas) y `detailViewsSeriesBySource` (ficha de la
 * propiedad). Solo con `metrics.segmented`; tiempo real con paridad (vivo == resumen); por dia, semana y mes; tope de
 * series con "Otras"; nunca mezcla datos de otro tenant.
 */
describe("D39 · series por origen para las barras apiladas", () => {
  let w: MetricsPanelWorld;
  let listingA: string;

  beforeAll(async () => {
    w = await startMetricsPanelWorld({ partitions: { from: "2026-10-01", to: "2026-11-30" } });
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.clearMetrics();
    await w.setTimezone("a", CORDOBA);
    await w.setTimezone("b", CORDOBA);
    w.features.clear();
    w.features.add(METRICS_FEATURES.traffic);
    w.h.clock.set(NOW);
    listingA = w.h.seed.a.listingId;
  });

  const overview = async (query: string, user: "ownerA" | "ownerB" = "ownerA") => {
    const res = await w.get(user, `/api/v1/metrics/overview?${query}`);
    expect(res.status, res.text).toBe(200);
    return {
      dto: Overview.parse(res.body).data,
      raw: res.body as { data: Record<string, unknown> },
    };
  };
  const listingMetrics = async (query: string, user: "ownerA" | "ownerB" = "ownerA") => {
    const res = await w.get(user, `/api/v1/metrics/listings/${listingA}?${query}`);
    expect(res.status, res.text).toBe(200);
    return {
      dto: ListingMetrics.parse(res.body).data,
      raw: res.body as { data: Record<string, unknown> },
    };
  };

  /** Entradas (D33) con atribucion en tres dias de dos semanas. */
  async function seedVisits(): Promise<void> {
    const entry = (at: string, visitor: string, channel: string | null, platform: string | null) =>
      w.event("a", at, { visitor, entry: true, channel, platform });
    // Martes 17: 2 de Instagram (paga), 1 de Google organico
    await entry("2026-11-17T14:00:00Z", "a1", "paid_social", "instagram");
    await entry("2026-11-17T14:05:00Z", "a2", "organic_social", "instagram");
    await entry("2026-11-17T14:10:00Z", "a3", "organic_search", "google");
    // Miercoles 18: directo y WhatsApp
    await entry("2026-11-18T14:00:00Z", "a4", "direct", null);
    await entry("2026-11-18T14:05:00Z", "a5", "messaging", "whatsapp");
    // Hoy (dia abierto, en vivo): Instagram, sin atribucion, y un evento anterior a D33 (entry ausente = entrada) de email
    await entry("2026-11-23T14:00:00Z", "a6", "paid_social", "instagram");
    await entry("2026-11-23T14:05:00Z", "a7", null, null);
    await w.event("a", "2026-11-23T14:10:00Z", { visitor: "a8", channel: "email", platform: null });
    // Una vista interna (no entrada) con atribucion: NO es una visita
    await w.event("a", "2026-11-23T14:15:00Z", {
      visitor: "a1",
      entry: false,
      channel: "paid_social",
      platform: "instagram",
    });
    // Otro tenant: nunca aparece en las series de A
    await w.event("b", "2026-11-18T14:00:00Z", {
      visitor: "b1",
      entry: true,
      channel: "organic_social",
      platform: "tiktok",
    });
  }

  it("por dia: cada barra se divide por origen y la suma de cada barra es el numero de Visitas de esa serie", async () => {
    await seedVisits();
    const { dto } = await overview("from=2026-11-17&to=2026-11-23&granularity=day");
    expect(dto.seriesBySource).toBeDefined();
    expect(table(dto.seriesBySource!)).toMatchObject({
      "2026-11-17": { instagram: 2, google: 1 },
      "2026-11-18": { direct: 1, whatsapp: 1 },
      "2026-11-23": { instagram: 1, unattributed: 1, email: 1 },
    });
    // Mismos periodos que `series` y la suma de las barras = Visitas (D33), periodo por periodo.
    expect(dto.seriesBySource!.map((p) => p.period)).toEqual(dto.series.map((p) => p.period));
    expect(dto.seriesBySource).toHaveLength(7);
    for (const [i, point] of dto.seriesBySource!.entries()) {
      const total = point.sources.reduce((n, s) => n + s.count, 0);
      expect(total, point.period).toBe(dto.series[i]!.visits);
    }
    // Sin TikTok de B ni la vista interna.
    expect(JSON.stringify(dto.seriesBySource)).not.toContain("tiktok");
  });

  it("por semana (lunes) y por mes: agrupa los dias del calendario del tenant", async () => {
    await seedVisits();
    const weekly = (await overview("from=2026-11-17&to=2026-11-23&granularity=week")).dto;
    expect(table(weekly.seriesBySource!)).toMatchObject({
      "2026-11-16": { instagram: 2, google: 1, direct: 1, whatsapp: 1 },
      "2026-11-23": { instagram: 1, unattributed: 1, email: 1 },
    });
    const monthly = (await overview("from=2026-11-17&to=2026-11-23&granularity=month")).dto;
    expect(table(monthly.seriesBySource!)).toEqual({
      "2026-11-01": { instagram: 3, google: 1, direct: 1, whatsapp: 1, unattributed: 1, email: 1 },
    });
    expect(monthly.series[0]!.visits).toBe(8);
  });

  it("tiempo real con paridad: lo vivo == lo resumido para el mismo dia (MET-06)", async () => {
    await seedVisits();
    const range = "from=2026-11-17&to=2026-11-23&granularity=day";
    const live = (await overview(range)).dto.seriesBySource;
    // El job resume los dias cerrados (16 al 22); hoy sigue en vivo.
    await w.summarize(NOW, ["a"]);
    w.h.clock.set(NOW);
    expect((await overview(range)).dto.seriesBySource).toEqual(live);
    // Y al resumir tambien el 23 (clock del dia siguiente) el numero de ese dia no cambia.
    await w.summarize("2026-11-24T15:00:00Z", ["a"]);
    w.h.clock.set("2026-11-24T15:00:00Z");
    const after = (await overview("from=2026-11-17&to=2026-11-24&granularity=day")).dto
      .seriesBySource!;
    expect(table(after)["2026-11-23"]).toEqual(table(live!)["2026-11-23"]);
  });

  it("solo con `metrics.segmented`: sin el plan el campo se omite (no es cero) y el resto de la respuesta no cambia", async () => {
    await seedVisits();
    w.features.clear();
    const { dto, raw } = await overview("from=2026-11-17&to=2026-11-23&granularity=day");
    expect("seriesBySource" in raw.data).toBe(false);
    expect(dto.seriesBySource).toBeUndefined();
    expect(dto.totals.visits).toBe(8);
    expect(dto.series.map((p) => p.visits)).toContain(3);
  });

  it("tope de series: las 6 con mas volumen con su nombre y el resto en `other`, igual en todas las barras", async () => {
    // 9 origenes distintos con volumenes decrecientes (el mismo conjunto debe salir en todas las barras).
    const plan: Array<[string | null, string | null, number]> = [
      ["organic_social", "instagram", 9],
      ["organic_social", "tiktok", 8],
      ["organic_social", "facebook", 7],
      ["organic_search", "google", 6],
      ["messaging", "whatsapp", 5],
      ["email", null, 4],
      ["referral", "other", 3], // other_utm
      ["direct", null, 2],
      [null, null, 1], // unattributed
    ];
    let n = 0;
    for (const [channel, platform, count] of plan) {
      for (let i = 0; i < count; i++) {
        n += 1;
        await w.event("a", "2026-11-23T13:00:00Z", {
          visitor: `v${String(n)}`,
          entry: true,
          channel,
          platform,
        });
      }
    }
    // El dia 20 solo hay un origen menor (`direct`): debe seguir el mismo criterio de agrupacion.
    await w.event("a", "2026-11-20T13:00:00Z", { visitor: "x", entry: true, channel: "direct" });
    const { dto } = await overview("from=2026-11-20&to=2026-11-23&granularity=day");
    const today = dto.seriesBySource!.find((p) => p.period === "2026-11-23")!;
    expect(today.sources).toHaveLength(MAX_SOURCE_SERIES + 1);
    expect(today.sources.map((s) => s.source)).toEqual([
      "instagram",
      "tiktok",
      "facebook",
      "google",
      "whatsapp",
      "email",
      "other",
    ]);
    // other = other_utm (3) + direct (2) + unattributed (1) de hoy.
    expect(today.sources.at(-1)).toEqual({ source: "other", count: 6 });
    // El dia 20: `direct` quedo dentro de "Otras" (no se nombra una serie distinta por barra).
    const day20 = dto.seriesBySource!.find((p) => p.period === "2026-11-20")!;
    expect(day20.sources).toEqual([{ source: "other", count: 1 }]);
    // Sigue sumando exactamente las visitas.
    for (const [i, point] of dto.seriesBySource!.entries()) {
      expect(point.sources.reduce((acc, s) => acc + s.count, 0)).toBe(dto.series[i]!.visits);
    }
  });

  it("aislamiento: B ve solo lo suyo y A no ve las visitas de B", async () => {
    await seedVisits();
    const b = (await overview("from=2026-11-17&to=2026-11-23&granularity=day", "ownerB")).dto;
    w.features.add(METRICS_FEATURES.traffic);
    const total = b.seriesBySource!.flatMap((p) => p.sources);
    // En el escenario de B no hay eventos de A (ni el enlace entre ambos): solo su propia visita de TikTok.
    expect(total.every((s) => s.source !== "instagram" && s.source !== "google")).toBe(true);
    expect(total).toEqual([{ source: "tiktok", count: 1 }]);
  });

  describe("ficha de la propiedad (GET /metrics/listings/:id)", () => {
    async function seedViews(): Promise<void> {
      const view = (
        at: string,
        visitor: string,
        channel: string | null,
        platform: string | null,
        listingId = listingA,
        tenant: "a" | "b" = "a",
      ) =>
        w.event(tenant, at, {
          eventType: "property_view",
          pageType: "listing",
          listingId,
          visitor,
          channel,
          platform,
        });
      await view("2026-11-17T14:00:00Z", "p1", "paid_social", "instagram");
      await view("2026-11-17T14:05:00Z", "p2", null, null);
      await view("2026-11-18T14:00:00Z", "p3", "organic_search", "google");
      await view("2026-11-23T14:00:00Z", "p4", "paid_social", "instagram");
      // Otra publicacion del tenant y una de B: no cuentan en esta ficha.
      await view(
        "2026-11-23T14:30:00Z",
        "p5",
        "organic_social",
        "tiktok",
        w.h.seed.b.listingId,
        "b",
      );
    }

    it("vistas del detalle por origen, con la granularidad pedida y la suma igual a `detailViews`", async () => {
      await seedViews();
      const day = (await listingMetrics("from=2026-11-17&to=2026-11-23&granularity=day")).dto;
      expect(table(day.detailViewsSeriesBySource!)).toMatchObject({
        "2026-11-17": { instagram: 1, unattributed: 1 },
        "2026-11-18": { google: 1 },
        "2026-11-23": { instagram: 1 },
      });
      expect(day.range.granularity).toBe("day");
      expect(
        day.detailViewsSeriesBySource!.reduce(
          (n, p) => n + p.sources.reduce((m, s) => m + s.count, 0),
          0,
        ),
      ).toBe(day.detailViews);
      const week = (await listingMetrics("from=2026-11-17&to=2026-11-23&granularity=week")).dto;
      expect(week.range.granularity).toBe("week");
      expect(table(week.detailViewsSeriesBySource!)).toEqual({
        "2026-11-16": { instagram: 1, unattributed: 1, google: 1 },
        "2026-11-23": { instagram: 1 },
      });
      const month = (await listingMetrics("from=2026-11-17&to=2026-11-23&granularity=month")).dto;
      expect(table(month.detailViewsSeriesBySource!)).toEqual({
        "2026-11-01": { instagram: 2, unattributed: 1, google: 1 },
      });
    });

    it("sin `granularity` rige el dia (expand/contract) y sin `metrics.segmented` el campo se omite", async () => {
      await seedViews();
      const plain = (await listingMetrics("from=2026-11-17&to=2026-11-23")).dto;
      expect(plain.range.granularity).toBe("day");
      expect(plain.detailViewsSeriesBySource).toHaveLength(7);
      w.features.clear();
      const { dto, raw } = await listingMetrics("from=2026-11-17&to=2026-11-23");
      expect("detailViewsSeriesBySource" in raw.data).toBe(false);
      expect(dto.detailViews).toBe(plain.detailViews);
    });

    it("tiempo real con paridad: al resumirse los dias la serie no cambia", async () => {
      await seedViews();
      const range = "from=2026-11-17&to=2026-11-23&granularity=day";
      const live = (await listingMetrics(range)).dto.detailViewsSeriesBySource;
      await w.summarize(NOW, ["a"]);
      w.h.clock.set(NOW);
      expect((await listingMetrics(range)).dto.detailViewsSeriesBySource).toEqual(live);
    });

    it("aislamiento: la ficha de una publicacion de B es 404 y nunca se mezclan las series", async () => {
      await seedViews();
      const res = await w.get(
        "ownerA",
        `/api/v1/metrics/listings/${w.h.seed.b.listingId}?from=2026-11-17&to=2026-11-23&granularity=week`,
      );
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain("tiktok");
    });
  });
});
