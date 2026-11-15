import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMetricSummaryRepository } from "../../src/db/repositories/metric-summary.repository.js";
import { createMetricSummaryService } from "../../src/modules/metrics/metrics.summary.service.js";
import { createErrorLogService } from "../../src/shared/errorlog/index.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import { summarizeMetrics } from "../../src/worker/jobs/summarize-metrics.js";
import {
  startMetricsPanelWorld,
  type MetricsPanelWorld,
} from "../../test-utils/metrics-panel-world.js";

const CORDOBA = "America/Argentina/Cordoba"; // UTC-3
const MADRID = "Europe/Madrid"; // UTC+1 (invierno) / UTC+2 (verano)

/**
 * Resumen nocturno y retencion del crudo (L06, M6-03): MET-05 (corte de dia por zona horaria, con cambio de zona y horario
 * de verano), MET-06 (idempotencia) y MET-07 (no se borra crudo sin su resumen). Postgres real con RLS: el job lista los
 * tenants con `system` y trabaja cada uno en su transaccion; las lecturas de las pruebas las hace `migrator`.
 */
describe("resumen nocturno de metricas (M6-03)", () => {
  let w: MetricsPanelWorld;

  beforeAll(async () => {
    w = await startMetricsPanelWorld({ partitions: { from: "2026-09-20", to: "2026-11-25" } });
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.clearMetrics();
    await w.setTimezone("a", CORDOBA);
    await w.setTimezone("b", MADRID);
    await w.setStatus("a", "active");
    await w.setStatus("b", "active");
  });

  const summaryRows = (tenant: "a" | "b", where = "TRUE") =>
    w.q<{
      day: string;
      eventType: string;
      pageType: string | null;
      channel: string | null;
      count: number;
      uniqueVisitors: number;
      entries: number;
    }>(
      `SELECT "day"::text AS day, "eventType", "pageType", "channel", "count", "uniqueVisitors", "entries"
       FROM "MetricSummary" WHERE "tenantId" = $1 AND ${where} ORDER BY "day", "eventType", "pageType", "channel"`,
      [w.tenantId[tenant]],
    );
  const markers = (tenant: "a" | "b") =>
    w.q<{
      day: string;
      timezone: string;
      windowStart: Date;
      windowEnd: Date;
      uniqueVisitors: number;
    }>(
      `SELECT "day"::text AS day, "timezone", "windowStart", "windowEnd", "uniqueVisitors"
       FROM "MetricSummaryDay" WHERE "tenantId" = $1 ORDER BY "day"`,
      [w.tenantId[tenant]],
    );
  const total = async (tenant: "a" | "b"): Promise<number> =>
    (await summaryRows(tenant)).reduce((n, row) => n + row.count, 0);
  const dayCount = async (tenant: "a" | "b", day: string): Promise<number> =>
    (await summaryRows(tenant, `"day" = '${day}'`)).reduce((n, row) => n + row.count, 0);
  const rawCount = async (table: "MetricEvent" | "SearchEvent", tenant: "a" | "b") =>
    Number(
      (
        await w.q<{ n: string }>(`SELECT count(*) AS n FROM "${table}" WHERE "tenantId" = $1`, [
          w.tenantId[tenant],
        ])
      )[0]!.n,
    );

  describe("MET-05 · cada tenant corta el dia en SU zona horaria", () => {
    it("el evento de las 23:30 locales cuenta en ese dia y el de las 00:30 en el siguiente, en cada zona", async () => {
      // A (Cordoba, UTC-3): 02:00 y 23:30 del 11, 00:30 del 12.
      await w.event("a", "2026-11-11T05:00:00Z", { visitor: "a1" });
      await w.event("a", "2026-11-12T02:30:00Z", { visitor: "a2" });
      await w.event("a", "2026-11-12T03:30:00Z", { visitor: "a3" });
      // B (Madrid, UTC+1 en noviembre): 23:30 del 11 y 00:30 del 12.
      await w.event("b", "2026-11-11T22:30:00Z", { visitor: "b1" });
      await w.event("b", "2026-11-11T23:30:00Z", { visitor: "b2" });

      const result = await w.summarize("2026-11-13T12:00:00Z");
      expect(result.tenantErrors).toBe(0);

      expect(await dayCount("a", "2026-11-11")).toBe(2);
      expect(await dayCount("a", "2026-11-12")).toBe(1);
      expect(await dayCount("b", "2026-11-11")).toBe(1);
      expect(await dayCount("b", "2026-11-12")).toBe(1);
      const markerA = await markers("a");
      expect(markerA.map((m) => m.day)).toEqual(["2026-11-11", "2026-11-12"]);
      expect(markerA[0]!.windowStart.toISOString()).toBe("2026-11-11T03:00:00.000Z");
      expect(markerA[0]!.windowEnd.toISOString()).toBe("2026-11-12T03:00:00.000Z");
      expect((await markers("b"))[0]!.windowStart.toISOString()).toBe("2026-11-10T23:00:00.000Z");
    });

    it("un dia no vence antes de las 03:00 locales de SU zona: a las 02:30Z ya vencio para Madrid (03:30) pero no para Cordoba (23:30)", async () => {
      await w.event("a", "2026-11-12T10:00:00Z");
      await w.event("b", "2026-11-12T10:00:00Z");
      await w.summarize("2026-11-14T02:30:00Z"); // 14 02:30Z: Madrid 03:30 del 14; Cordoba 23:30 del 13
      expect((await markers("b")).map((m) => m.day)).toContain("2026-11-13");
      expect((await markers("a")).map((m) => m.day)).not.toContain("2026-11-13");
      expect((await markers("a")).map((m) => m.day)).toContain("2026-11-12");
    });

    it("cambio de zona horaria: ni huecos ni solapes (cada evento cuenta una sola vez) y el marcador guarda la zona con que se corto", async () => {
      // Un evento por hora entre el 11 y el 14 (UTC).
      for (let hour = 0; hour < 72; hour += 1) {
        await w.event("a", new Date(Date.UTC(2026, 10, 11, hour)).toISOString(), {
          visitor: `v${String(hour)}`,
        });
      }
      await w.summarize("2026-11-12T12:00:00Z"); // resume hasta el 11 con Cordoba (el primer evento es del 10 a las 21:00 locales)
      expect((await markers("a")).map((m) => m.day)).toEqual(["2026-11-10", "2026-11-11"]);
      await w.setTimezone("a", MADRID); // el tenant se muda de zona
      await w.summarize("2026-11-15T12:00:00Z");
      const all = await markers("a");
      expect(all.map((m) => m.day)).toEqual([
        "2026-11-10",
        "2026-11-11",
        "2026-11-12",
        "2026-11-13",
        "2026-11-14",
      ]);
      expect(all.map((m) => m.timezone)).toEqual([CORDOBA, CORDOBA, MADRID, MADRID, MADRID]);
      for (let i = 1; i < all.length; i += 1) {
        expect(all[i]!.windowStart.getTime(), all[i]!.day).toBe(all[i - 1]!.windowEnd.getTime());
      }
      // Todos los eventos que caen dentro de las ventanas se cuentan exactamente una vez.
      const covered = await w.q<{ n: string }>(
        `SELECT count(*) AS n FROM "MetricEvent" e WHERE e."tenantId" = $1
           AND EXISTS (SELECT 1 FROM "MetricSummaryDay" s WHERE s."tenantId" = e."tenantId"
                       AND e."occurredAt" >= s."windowStart" AND e."occurredAt" < s."windowEnd")`,
        [w.tenantId.a],
      );
      expect(await total("a")).toBe(Number(covered[0]!.n));
      expect(await total("a")).toBe(72);
    });

    it("horario de verano: el dia del cambio de hora dura 25 h y sus eventos caen en el dia correcto (Madrid, 25/10/2026)", async () => {
      // Antes del cambio UTC+2: la medianoche del 25 es 24T22:00Z. Despues UTC+1: la del 26 es 25T23:00Z.
      await w.event("b", "2026-10-24T21:30:00Z"); // 23:30 del 24 -> dia 24
      await w.event("b", "2026-10-24T22:30:00Z"); // 00:30 del 25 -> dia 25
      await w.event("b", "2026-10-25T22:30:00Z"); // 23:30 del 25 (ya UTC+1) -> dia 25
      await w.event("b", "2026-10-25T23:30:00Z"); // 00:30 del 26 -> dia 26
      await w.summarize("2026-10-28T12:00:00Z", ["b"]);
      expect(await dayCount("b", "2026-10-24")).toBe(1);
      expect(await dayCount("b", "2026-10-25")).toBe(2);
      expect(await dayCount("b", "2026-10-26")).toBe(1);
      const day25 = (await markers("b")).find((m) => m.day === "2026-10-25")!;
      expect((day25.windowEnd.getTime() - day25.windowStart.getTime()) / 3_600_000).toBe(25);
    });
  });

  describe("agregados por dimension (L06)", () => {
    it("cuenta eventos y visitantes unicos por dimension, y las entradas (page_view con atribucion)", async () => {
      const listing = w.h.seed.a.listingId;
      const at = (hour: number) => `2026-11-11T${String(hour).padStart(2, "0")}:00:00Z`;
      await w.event("a", at(10), { visitor: "ana", channel: "organic_search", platform: "google" });
      await w.event("a", at(11), { visitor: "ana", pageType: "listing" });
      await w.event("a", at(12), { visitor: "beto", channel: "direct" });
      await w.event("a", at(13), { visitor: "beto", pageType: "listing" });
      await w.event("a", at(14), { visitor: "caro", pageType: "listing" });
      await w.event("a", at(15), {
        eventType: "property_view",
        pageType: "property_detail",
        listingId: listing,
        visitor: "ana",
      });
      await w.event("a", at(16), {
        eventType: "property_view",
        pageType: "property_detail",
        listingId: listing,
        visitor: "beto",
      });
      await w.event("a", at(17), {
        eventType: "whatsapp_click",
        pageType: "property_detail",
        listingId: listing,
        visitor: "ana",
      });
      await w.summarize("2026-11-13T12:00:00Z");

      const rows = await summaryRows("a", `"day" = '2026-11-11'`);
      const find = (eventType: string, pageType: string | null, channel: string | null) =>
        rows.find(
          (r) => r.eventType === eventType && r.pageType === pageType && r.channel === channel,
        );
      expect(find("page_view", "home", "organic_search")).toMatchObject({
        count: 1,
        uniqueVisitors: 1,
        entries: 1,
      });
      expect(find("page_view", "home", "direct")).toMatchObject({ count: 1, entries: 1 });
      expect(find("page_view", "listing", null)).toMatchObject({
        count: 3,
        uniqueVisitors: 3,
        entries: 0,
      });
      expect(find("property_view", "property_detail", null)).toMatchObject({
        count: 2,
        uniqueVisitors: 2,
      });
      expect(find("whatsapp_click", "property_detail", null)).toMatchObject({ count: 1 });
      // El marcador guarda los visitantes unicos del dia (con page_view): ana, beto y caro.
      expect((await markers("a"))[0]!.uniqueVisitors).toBe(3);
    });

    it("un dia sin eventos igual queda marcado (las ventanas son contiguas) y no genera filas", async () => {
      await w.event("a", "2026-11-09T10:00:00Z");
      await w.event("a", "2026-11-12T10:00:00Z");
      await w.summarize("2026-11-14T12:00:00Z", ["a"]);
      expect((await markers("a")).map((m) => m.day)).toEqual([
        "2026-11-09",
        "2026-11-10",
        "2026-11-11",
        "2026-11-12",
        "2026-11-13",
      ]);
      expect(await dayCount("a", "2026-11-10")).toBe(0);
    });
  });

  describe("MET-06 · idempotencia", () => {
    it("correr el job dos veces (o varias) deja exactamente lo mismo", async () => {
      await w.event("a", "2026-11-10T12:00:00Z", { visitor: "x", channel: "direct" });
      await w.event("a", "2026-11-11T12:00:00Z", { visitor: "y" });
      await w.search("a", "2026-11-10T13:00:00Z", { resultCount: 0 });
      await w.summarize("2026-11-13T12:00:00Z");
      const snapshot = async () =>
        JSON.stringify([
          await summaryRows("a"),
          await w.q(`SELECT * FROM "MetricSummary" WHERE "tenantId" = $1 ORDER BY "id"`, [
            w.tenantId.a,
          ]),
          await w.q(`SELECT * FROM "SearchSummary" WHERE "tenantId" = $1 ORDER BY "id"`, [
            w.tenantId.a,
          ]),
          await w.q(`SELECT * FROM "MetricSummaryDay" WHERE "tenantId" = $1 ORDER BY "day"`, [
            w.tenantId.a,
          ]),
        ]);
      const first = await snapshot();
      const again = await w.summarize("2026-11-13T12:00:00Z");
      await w.summarize("2026-11-13T18:00:00Z");
      expect(again.daysSummarized).toBe(0);
      expect(await snapshot()).toBe(first);
    });

    it("recalcular un dia ya resumido da el mismo resultado (los conteos no se duplican)", async () => {
      await w.event("a", "2026-11-11T12:00:00Z", { visitor: "x" });
      await w.event("a", "2026-11-11T13:00:00Z", { visitor: "x", pageType: "listing" });
      await w.summarize("2026-11-13T12:00:00Z");
      const before = await summaryRows("a");
      const service = createMetricSummaryService({
        repository: createMetricSummaryRepository(w.h.sequelize),
      });
      await withTenantContext(w.h.sequelize, w.tenantId.a, () =>
        service.recomputeDay(w.tenantId.a, "2026-11-11", new Date("2026-11-13T12:00:00Z")),
      );
      await withTenantContext(w.h.sequelize, w.tenantId.a, () =>
        service.recomputeDay(w.tenantId.a, "2026-11-11", new Date("2026-11-13T12:00:00Z")),
      );
      expect(await summaryRows("a")).toEqual(before);
    });

    it("un evento que llega tarde a un dia ya resumido NO cambia el resumen (el dia no se recalcula solo) hasta recalcularlo", async () => {
      await w.event("a", "2026-11-11T12:00:00Z");
      await w.summarize("2026-11-13T12:00:00Z");
      await w.event("a", "2026-11-11T13:00:00Z", { visitor: "tarde" });
      await w.summarize("2026-11-13T18:00:00Z");
      expect(await dayCount("a", "2026-11-11")).toBe(1);
      const service = createMetricSummaryService({
        repository: createMetricSummaryRepository(w.h.sequelize),
      });
      await withTenantContext(w.h.sequelize, w.tenantId.a, () =>
        service.recomputeDay(w.tenantId.a, "2026-11-11", new Date("2026-11-13T18:00:00Z")),
      );
      expect(await dayCount("a", "2026-11-11")).toBe(2);
    });
  });

  describe("MET-07 · el crudo no se borra sin su resumen", () => {
    it("con el cron caido, el crudo viejo SIN resumen queda; el que tiene resumen y mas de 30 dias se borra; el reciente se conserva", async () => {
      const old1 = "2026-09-26T15:00:00Z"; // resumido por la corrida inicial
      const old2 = "2026-10-02T15:00:00Z"; // viejo pero SIN resumen (el cron cayo)
      const old3 = "2026-10-20T15:00:00Z"; // viejo (mas de 30 dias al 20/11) y SIN resumen
      const recent = "2026-11-10T15:00:00Z"; // dentro de los 30 dias
      for (const at of [old1, old2, old3, recent]) {
        await w.event("a", at);
        await w.search("a", at, { resultCount: 0 });
      }
      await w.summarize("2026-09-29T12:00:00Z", ["a"]); // resume el 26 al 28; despues el cron "cae"

      // Vuelve el 20/11 pero con poco presupuesto: resume solo 3 dias (29/9 al 1/10). El 2/10 y el 20/10 siguen sin resumen.
      w.h.clock.set("2026-11-20T12:00:00Z");
      const limited = await summarizeMetrics(
        { sequelize: w.h.sequelize, maxDaysPerRun: 3 },
        w.h.clock,
        {
          tenantIds: [w.tenantId.a],
        },
      );
      expect(limited.daysSummarized).toBe(3);
      const days = async (table: "MetricEvent" | "SearchEvent") =>
        (
          await w.q<{ day: string }>(
            `SELECT "day"::text AS day FROM "${table}" WHERE "tenantId" = $1 ORDER BY 1`,
            [w.tenantId.a],
          )
        ).map((r) => r.day);
      for (const table of ["MetricEvent", "SearchEvent"] as const) {
        // old1 (con resumen y vencido) se borro; old2, old3 (sin resumen) y recent siguen.
        expect(await days(table), table).toEqual(["2026-10-02", "2026-10-20", "2026-11-10"]);
      }

      // Con presupuesto completo se resumen los atrasados y recien entonces se borran los viejos.
      const full = await summarizeMetrics({ sequelize: w.h.sequelize }, w.h.clock, {
        tenantIds: [w.tenantId.a],
      });
      expect(full.tenantErrors).toBe(0);
      expect(full.rawDeleted).toBeGreaterThanOrEqual(4);
      for (const table of ["MetricEvent", "SearchEvent"] as const) {
        expect(await days(table), table).toEqual(["2026-11-10"]);
      }
      // El resumen es PERMANENTE: nada de lo borrado se perdio.
      expect(await dayCount("a", "2026-09-26")).toBe(1);
      expect(await dayCount("a", "2026-10-02")).toBe(1);
      expect(await dayCount("a", "2026-10-20")).toBe(1);
    });

    it("un dia con resumen pero dentro de los 30 dias no se borra; tampoco el crudo de otro tenant", async () => {
      await w.event("a", "2026-11-05T12:00:00Z");
      await w.event("b", "2026-09-26T12:00:00Z"); // viejo de B: sin resumen de B (no se corre para B)
      await w.summarize("2026-11-20T12:00:00Z", ["a"]);
      expect(await rawCount("MetricEvent", "a")).toBe(1);
      expect(await rawCount("MetricEvent", "b")).toBe(1);
    });

    it("el crudo que ninguna ventana cubre no se borra aunque tenga mas de 30 dias (hueco entre marcadores)", async () => {
      await w.event("a", "2026-09-26T12:00:00Z");
      await w.summarize("2026-09-28T12:00:00Z", ["a"]); // marca el 26 (y el 27)
      // Un evento viejo en una ventana que nadie resumio (antes del primer marcador).
      await w.event("a", "2026-09-22T12:00:00Z");
      await w.summarize("2026-11-20T12:00:00Z", ["a"]);
      expect(
        (
          await w.q<{ day: string }>(
            `SELECT "day"::text AS day FROM "MetricEvent" WHERE "tenantId" = $1`,
            [w.tenantId.a],
          )
        ).map((r) => r.day),
      ).toEqual(["2026-09-22"]);
    });

    it("si el resumen de un tenant falla, su crudo NO se borra, se avisa sin datos personales y el otro tenant sigue", async () => {
      await w.event("a", "2026-09-26T12:00:00Z");
      await w.event("b", "2026-09-26T12:00:00Z");
      await w.summarize("2026-09-28T12:00:00Z"); // ambos resumidos
      await w.setTimezone("a", "Mars/Olympus_Mons"); // zona inexistente: el resumen de A falla
      await w.event("a", "2026-09-27T12:00:00Z");
      const errorLog = createErrorLogService({ sequelize: w.h.sequelize, clock: w.h.clock });
      w.h.clock.set("2026-11-20T12:00:00Z");
      const result = await summarizeMetrics({ sequelize: w.h.sequelize, errorLog }, w.h.clock);
      expect(result.tenantErrors).toBe(1);
      expect(await rawCount("MetricEvent", "a")).toBe(2); // no se borro nada de A
      expect(await rawCount("MetricEvent", "b")).toBe(0); // B termino: resumio y borro
      const alerts = await w.q<{ tenantId: string | null; message: string }>(
        `SELECT "tenantId", "message" FROM "ErrorLog" WHERE "errorType" = 'MetricSummaryFailed'`,
      );
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.tenantId).toBe(w.tenantId.a);
      expect(alerts[0]!.message).not.toMatch(/@|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
    });
  });

  describe("busquedas en rangos y demanda insatisfecha", () => {
    it("agrega por combinacion en rangos, cuenta las de 0 resultados, resuelve slugs a ids y deja fuera las que no resuelven", async () => {
      const [type] = await w.q<{ slug: string; id: string }>(
        `SELECT "slug", "id" FROM "PropertyType" WHERE "id" = $1`,
        [w.h.seed.catalog.propertyTypeId],
      );
      const [locality] = await w.q<{ slug: string; id: string }>(
        `SELECT "slug", "id" FROM "Locality" WHERE "id" = $1`,
        [w.w.geo.localityId],
      );
      const base = {
        operation: "sale",
        propertyType: type!.slug,
        locality: locality!.slug,
        currency: "USD",
      };
      const at = "2026-11-11T12:00:00Z";
      await w.search("a", at, {
        ...base,
        bedrooms: 2,
        priceMax: 8_000_000,
        resultCount: 0,
        visitor: "s1",
      });
      await w.search("a", at, {
        ...base,
        bedrooms: 2,
        priceMax: 9_000_000,
        resultCount: 0,
        visitor: "s2",
      });
      await w.search("a", at, {
        ...base,
        bedrooms: 2,
        priceMax: 9_500_000,
        resultCount: 5,
        visitor: "s3",
      });
      await w.search("a", at, {
        ...base,
        bedrooms: 5,
        priceMax: 90_000_000,
        resultCount: 0,
        visitor: "s4",
      });
      await w.search("a", at, { operation: "rent", resultCount: 0, visitor: "s5" });
      await w.search("a", at, {
        ...base,
        propertyType: "no-existe",
        resultCount: 0,
        visitor: "s6",
      });
      const result = await w.summarize("2026-11-13T12:00:00Z", ["a"]);
      expect(result.unresolvedSearches).toBe(1);

      const rows = await w.q<{
        operation: string | null;
        propertyTypeId: string | null;
        localityId: string | null;
        bedroomsBucket: string;
        currency: string | null;
        priceMin: string | null;
        priceMax: string | null;
        searches: number;
        zeroResults: number;
      }>(
        `SELECT "operation", "propertyTypeId", "localityId", "bedroomsBucket", "currency", "priceMin"::text AS "priceMin",
                "priceMax"::text AS "priceMax", "searches", "zeroResults"
         FROM "SearchSummary" WHERE "tenantId" = $1 ORDER BY "operation", "bedroomsBucket"`,
        [w.tenantId.a],
      );
      expect(rows).toHaveLength(3);
      // 80.000, 90.000 y 95.000 USD con 2 dormitorios: el mismo rango [50.000, 100.000).
      expect(rows.find((r) => r.bedroomsBucket === "2")).toMatchObject({
        operation: "sale",
        propertyTypeId: type!.id,
        localityId: locality!.id,
        currency: "USD",
        priceMin: "5000000",
        priceMax: "10000000",
        searches: 3,
        zeroResults: 2,
      });
      expect(rows.find((r) => r.bedroomsBucket === "4_plus")).toMatchObject({
        priceMin: "40000000",
        priceMax: null,
        searches: 1,
        zeroResults: 1,
      });
      expect(rows.find((r) => r.operation === "rent")).toMatchObject({
        propertyTypeId: null,
        localityId: null,
        bedroomsBucket: "any",
        currency: null,
        priceMin: null,
      });
    });
  });

  describe("alcance del job (D20)", () => {
    it("un tenant purgado no se resume; los demas si", async () => {
      await w.event("a", "2026-11-11T12:00:00Z");
      await w.event("b", "2026-11-11T12:00:00Z");
      await w.setStatus("a", "purged");
      try {
        const result = await w.summarize("2026-11-13T12:00:00Z");
        expect(result.tenants).toBe(1);
        expect(await markers("a")).toEqual([]);
        expect((await markers("b")).length).toBeGreaterThan(0);
      } finally {
        await w.setStatus("a", "active");
      }
    });

    it("descarta las sales diarias vencidas (D3: a las 24 h) y conserva la de hoy", async () => {
      await w.q(
        `INSERT INTO "DailySalt" ("day","salt") VALUES ('2020-01-01', $1) ON CONFLICT DO NOTHING`,
        ["a".repeat(64)],
      );
      const [today] = await w.q<{ day: string }>(
        `SELECT to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day`,
      );
      await w.q(`INSERT INTO "DailySalt" ("day","salt") VALUES ($1, $2) ON CONFLICT DO NOTHING`, [
        today!.day,
        "b".repeat(64),
      ]);
      const result = await w.summarize("2026-11-13T12:00:00Z", ["a"]);
      expect(result.saltsDeleted).toBeGreaterThanOrEqual(1);
      const days = (await w.q<{ day: string }>(`SELECT "day"::text AS day FROM "DailySalt"`)).map(
        (r) => r.day,
      );
      expect(days).not.toContain("2020-01-01");
      expect(days).toContain(today!.day);
    });
  });
});
