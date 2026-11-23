import { randomUUID } from "node:crypto";
import {
  ApiErrorResponseSchema,
  MetricsListingDtoSchema,
  MetricsOverviewDtoSchema,
  apiSuccessSchema,
} from "@smartprop/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  startMetricsPanelWorld,
  type MetricsPanelWorld,
} from "../../test-utils/metrics-panel-world.js";

const CORDOBA = "America/Argentina/Cordoba"; // UTC-3, sin horario de verano
const NOW = "2026-11-14T12:00:00Z"; // 09:00 del 14 en Cordoba
const RANGE = "from=2026-11-10&to=2026-11-14";

const Overview = apiSuccessSchema(MetricsOverviewDtoSchema);
const ListingMetrics = apiSuccessSchema(MetricsListingDtoSchema);

/**
 * D33 (visitas = entradas, paginas vistas y desglose por tipo de pagina), D34 (apariciones en resultados por publicacion y
 * `GET /metrics/listings/:id`). Postgres real con RLS, dos tenants, la ingesta real firmada y el job de resumen real. La
 * paridad vivo == resumen (MET-06) se prueba con el reloj inyectado cruzando el corte de dia de `Tenant.timezone`.
 */
describe("D33 y D34 · visitas, paginas vistas y metricas por publicacion", () => {
  let w: MetricsPanelWorld;
  let listingA: string;
  let listingB: string;

  beforeAll(async () => {
    w = await startMetricsPanelWorld({ partitions: { from: "2026-10-01", to: "2026-11-20" } });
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
    w.h.clock.set(NOW);
    listingA = w.h.seed.a.listingId;
    listingB = w.h.seed.b.listingId;
  });

  const overview = async (query: string, user: "ownerA" | "ownerB" | "agentA" = "ownerA") =>
    Overview.parse((await w.get(user, `/api/v1/metrics/overview?${query}`).expect(200)).body).data;
  const listingMetrics = async (
    id: string,
    query = RANGE,
    user: "ownerA" | "ownerB" | "agentA" | "adminA" = "ownerA",
  ) =>
    ListingMetrics.parse(
      (await w.get(user, `/api/v1/metrics/listings/${id}?${query}`).expect(200)).body,
    ).data;
  const impressionRows = (tenant: "a" | "b") =>
    w.q<{ listingId: string; day: string; count: number }>(
      `SELECT "listingId", "day"::text AS "day", "count" FROM "ListingImpressionDay"
        WHERE "tenantId" = $1 ORDER BY "day", "listingId"`,
      [w.tenantId[tenant]],
    );
  const impression = (ids: string[]) => ({
    type: "search_impression",
    pageType: "listing",
    locale: "es",
    listingIds: ids,
  });

  describe("D33 · visitas = entradas; paginas vistas = todos los page_view", () => {
    async function seedNavigation(): Promise<void> {
      // Ana entra por la home (entrada) y navega a propiedades y contacto; Beto entra por un evento anterior a D33
      // (`entry` ausente = entrada); Caro recarga la home (no es una visita nueva).
      await w.event("a", "2026-11-14T10:00:00Z", { visitor: "ana", entry: true });
      await w.event("a", "2026-11-14T10:01:00Z", {
        visitor: "ana",
        pageType: "listing",
        entry: false,
      });
      await w.event("a", "2026-11-14T10:02:00Z", {
        visitor: "ana",
        pageType: "contact",
        entry: false,
      });
      await w.event("a", "2026-11-14T11:00:00Z", { visitor: "beto" });
      await w.event("a", "2026-11-14T11:30:00Z", { visitor: "caro", entry: false });
    }

    it("el panel muestra Visitas (entradas), Paginas vistas (todas) y Visitantes unicos, con el desglose por tipo de pagina", async () => {
      await seedNavigation();
      const dto = await overview(RANGE);
      expect(dto.totals).toMatchObject({ visits: 2, pageViews: 5, uniqueVisitors: 3 });
      expect(dto.series.at(-1)).toMatchObject({
        period: "2026-11-14",
        visits: 2,
        pageViews: 5,
        uniqueVisitors: 3,
      });
      expect(dto.pageViewsByPage).toEqual([
        { pageType: "home", pageViews: 3, uniqueVisitors: 3 },
        { pageType: "contact", pageViews: 1, uniqueVisitors: 1 },
        { pageType: "listing", pageViews: 1, uniqueVisitors: 1 },
      ]);
    });

    it("las paginas vistas por tipo suman exactamente las paginas vistas totales", async () => {
      await seedNavigation();
      const dto = await overview(RANGE);
      const total = (dto.pageViewsByPage ?? []).reduce((sum, row) => sum + row.pageViews, 0);
      expect(total).toBe(dto.totals.pageViews);
    });

    it("la ingesta real guarda `entry` (ausente = null = entrada) y el panel lo cuenta en el mismo segundo", async () => {
      const pv = (extra: Record<string, unknown>) => ({
        type: "page_view",
        pageType: "home",
        locale: "es",
        ...extra,
      });
      expect((await w.ingest("a", [pv({ entry: true })], "203.0.113.21")).status).toBe(204);
      expect((await w.ingest("a", [pv({ entry: false })], "203.0.113.22")).status).toBe(204);
      expect((await w.ingest("a", [pv({})], "203.0.113.23")).status).toBe(204);
      const rows = await w.q<{ entry: boolean | null }>(
        `SELECT "entry" FROM "MetricEvent" WHERE "tenantId" = $1 ORDER BY "entry" NULLS LAST`,
        [w.tenantId.a],
      );
      expect(rows.map((r) => r.entry)).toEqual([false, true, null]);
      const dto = await overview("preset=last_7_days");
      expect(dto.totals).toMatchObject({ visits: 2, pageViews: 3, uniqueVisitors: 3 });
    });

    it("los resumenes viejos (antes de D33) siguen mostrando visits = pageViews", async () => {
      // Un dia ya resumido ANTES de D33: la migracion le dejo `visits = count` en los page_view.
      await w.q(
        `INSERT INTO "MetricSummaryDay" ("tenantId","day","timezone","windowStart","windowEnd","events","searches","uniqueVisitors")
         VALUES ($1,'2026-11-10',$2,'2026-11-10T03:00:00Z','2026-11-11T03:00:00Z',9,0,6)`,
        [w.tenantId.a, CORDOBA],
      );
      await w.q(
        `INSERT INTO "MetricSummary" ("tenantId","day","eventType","pageType","count","uniqueVisitors","entries","visits")
         VALUES ($1,'2026-11-10','page_view','home',9,6,4,9)`,
        [w.tenantId.a],
      );
      const dto = await overview("from=2026-11-10&to=2026-11-10");
      expect(dto.totals).toMatchObject({ visits: 9, pageViews: 9, uniqueVisitors: 6 });
    });

    it("MET-06 · paridad vivo == resumen con el reloj cruzando el corte de dia de Tenant.timezone", async () => {
      // 23:30 del 13 y 00:30 del 14 en Cordoba (UTC-3); un evento de otro tipo y de otro tenant que no deben mezclarse.
      await w.event("a", "2026-11-14T02:30:00Z", { visitor: "ana", entry: true });
      await w.event("a", "2026-11-14T02:40:00Z", {
        visitor: "ana",
        pageType: "listing",
        entry: false,
      });
      await w.event("a", "2026-11-14T03:30:00Z", { visitor: "beto" });
      await w.event("a", "2026-11-14T03:45:00Z", {
        visitor: "beto",
        pageType: "contact",
        entry: false,
      });
      await w.event("a", "2026-11-14T03:50:00Z", { visitor: "beto", eventType: "whatsapp_click" });
      await w.event("b", "2026-11-14T03:30:00Z", { visitor: "ana", entry: true });
      const query = "from=2026-11-13&to=2026-11-14";

      w.h.clock.set("2026-11-15T05:00:00Z"); // 02:00 del 15: ningun dia vencido, todo en vivo
      const live = await overview(query);
      expect(
        await w.q(`SELECT 1 FROM "MetricSummaryDay" WHERE "tenantId" = $1`, [w.tenantId.a]),
      ).toHaveLength(0);
      expect(live.series.map((p) => [p.period, p.visits, p.pageViews, p.uniqueVisitors])).toEqual([
        ["2026-11-13", 1, 2, 1],
        ["2026-11-14", 1, 2, 1],
      ]);

      await w.summarize("2026-11-15T07:00:00Z"); // 04:00 del 15: vencieron el 13 y el 14
      expect(
        await w.q(`SELECT 1 FROM "MetricSummaryDay" WHERE "tenantId" = $1`, [w.tenantId.a]),
      ).toHaveLength(2);
      const summarized = await overview(query);
      expect(summarized.totals).toEqual(live.totals);
      expect(summarized.series).toEqual(live.series);
      expect(summarized.pageViewsByPage).toEqual(live.pageViewsByPage);

      // Idempotente: volver a resumir no cambia nada.
      await w.summarize("2026-11-15T08:00:00Z");
      expect((await overview(query)).totals).toEqual(live.totals);
      // El resumen guarda `visits` por fila: solo en page_view.
      const stored = await w.q<{ eventType: string; visits: number; count: number }>(
        `SELECT "eventType", sum("visits")::int AS "visits", sum("count")::int AS "count"
           FROM "MetricSummary" WHERE "tenantId" = $1 GROUP BY "eventType" ORDER BY 1`,
        [w.tenantId.a],
      );
      expect(stored).toEqual([
        { eventType: "page_view", visits: 2, count: 4 },
        { eventType: "whatsapp_click", visits: 0, count: 1 },
      ]);
    });

    it("el panel de B no ve las visitas de A", async () => {
      await seedNavigation();
      const b = await overview(RANGE, "ownerB");
      expect(b.totals).toMatchObject({ visits: 0, pageViews: 0 });
      expect(b.pageViewsByPage ?? []).toEqual([]);
    });
  });

  describe("D34 · ingesta de search_impression", () => {
    it("suma al contador diario de la publicacion publicada del tenant de la firma, solo con una fila liviana de frecuencia", async () => {
      expect((await w.ingest("a", [impression([listingA])], "203.0.113.31")).status).toBe(204);
      expect((await w.ingest("a", [impression([listingA])], "203.0.113.32")).status).toBe(204);
      expect(await impressionRows("a")).toEqual([
        { listingId: listingA, day: "2026-11-14", count: 2 },
      ]);
      // La fila liviana no lleva publicacion ni nada nuevo del visitante: solo cuenta para el tope por visitante.
      const light = await w.q<{
        listingId: string | null;
        postId: string | null;
        section: string | null;
      }>(
        `SELECT "listingId","postId","section" FROM "MetricEvent" WHERE "eventType" = 'search_impression'`,
      );
      expect(light).toEqual([
        { listingId: null, postId: null, section: null },
        { listingId: null, postId: null, section: null },
      ]);
    });

    it("tope por lote: 4 apariciones en un lote -> 3 cuentan y la cuarta se rechaza (visitor_rate_exceeded) sin sumar", async () => {
      const events = [
        impression([listingA]),
        impression([listingA, randomUUID()]),
        impression([randomUUID(), listingA]),
        impression([listingA, randomUUID(), randomUUID()]),
      ];
      expect((await w.ingest("a", events, "203.0.113.60")).status).toBe(204);
      expect(await impressionRows("a")).toEqual([
        { listingId: listingA, day: "2026-11-14", count: 3 },
      ]);
      const rejected = await w.q<{ reason: string; count: number }>(
        `SELECT "reason","count" FROM "MetricRejection" WHERE "tenantId" = $1`,
        [w.tenantId.a],
      );
      expect(rejected).toEqual([{ reason: "visitor_rate_exceeded", count: 1 }]);
    });

    it("tope por visitante y minuto ENTRE requests: pasados 10, el excedente se rechaza y el contador no sube", async () => {
      // El mismo visitante (misma IP y user-agent firmados) manda una aparicion por request.
      for (let i = 0; i < 10; i++) {
        expect((await w.ingest("a", [impression([listingA])], "203.0.113.61")).status).toBe(204);
      }
      expect(await impressionRows("a")).toEqual([
        { listingId: listingA, day: "2026-11-14", count: 10 },
      ]);
      // Los dos requests siguientes superan el tope: 204 igual (un bot no aprende cual filtro lo paro), pero no suman.
      expect((await w.ingest("a", [impression([listingA])], "203.0.113.61")).status).toBe(204);
      expect(
        (await w.ingest("a", [impression([listingA, randomUUID()])], "203.0.113.61")).status,
      ).toBe(204);
      expect(await impressionRows("a")).toEqual([
        { listingId: listingA, day: "2026-11-14", count: 10 },
      ]);
      const rejected = await w.q<{ reason: string; count: number }>(
        `SELECT "reason","count" FROM "MetricRejection" WHERE "tenantId" = $1`,
        [w.tenantId.a],
      );
      expect(rejected).toEqual([{ reason: "visitor_rate_exceeded", count: 2 }]);
      // Otro visitante (otra IP) no esta afectado, y el tope propio no frena otros eventos del primero.
      expect((await w.ingest("a", [impression([listingA])], "203.0.113.62")).status).toBe(204);
      expect(
        (
          await w.ingest(
            "a",
            [{ type: "page_view", pageType: "home", locale: "es" }],
            "203.0.113.61",
          )
        ).status,
      ).toBe(204);
      expect((await impressionRows("a"))[0]!.count).toBe(11);
      expect(
        await w.q(
          `SELECT 1 FROM "MetricEvent" WHERE "eventType" = 'page_view' AND "tenantId" = $1`,
          [w.tenantId.a],
        ),
      ).toHaveLength(1);
    });

    it("paridad vivo == resumen: las filas livianas no son page_view ni cambian las visitas, paginas vistas ni unicos", async () => {
      await w.event("a", "2026-11-14T10:00:00Z", { visitor: "ana", entry: true });
      expect((await w.ingest("a", [impression([listingA])], "203.0.113.63")).status).toBe(204);
      w.h.clock.set("2026-11-15T05:00:00Z");
      const live = await overview("from=2026-11-14&to=2026-11-14");
      expect(live.totals).toMatchObject({ visits: 1, pageViews: 1, uniqueVisitors: 1 });
      expect(live.pageViewsByPage).toEqual([{ pageType: "home", pageViews: 1, uniqueVisitors: 1 }]);
      const liveListing = await listingMetrics(listingA, "from=2026-11-14&to=2026-11-14");
      await w.summarize("2026-11-15T07:00:00Z");
      const summarized = await overview("from=2026-11-14&to=2026-11-14");
      expect(summarized.totals).toEqual(live.totals);
      expect(summarized.series).toEqual(live.series);
      expect(summarized.pageViewsByPage).toEqual(live.pageViewsByPage);
      expect(await listingMetrics(listingA, "from=2026-11-14&to=2026-11-14")).toEqual(liveListing);
      expect(liveListing.searchImpressions).toBe(1);
    });

    it("descarta en silencio los ids de OTRO tenant, de borradores y de publicaciones pausadas: responde 204 sin rechazos", async () => {
      const { listingId: draft } = await w.w.publishableListing("ownerA");
      const paused = (await w.w.publishableListing("ownerA")).listingId;
      await w.q(
        `UPDATE "Listing" SET "status" = 'published', "publishedAt" = now() WHERE "id" = $1`,
        [paused],
      );
      await w.q(`UPDATE "Listing" SET "status" = 'paused' WHERE "id" = $1`, [paused]);
      const res = await w.ingest(
        "a",
        [impression([listingB, draft, paused, listingA, randomUUID()])],
        "203.0.113.33",
      );
      expect(res.status).toBe(204);
      expect(res.text).toBe("");
      expect(await impressionRows("a")).toEqual([
        { listingId: listingA, day: "2026-11-14", count: 1 },
      ]);
      expect(await impressionRows("b")).toEqual([]);
      expect(
        await w.q(`SELECT 1 FROM "MetricRejection" WHERE "tenantId" = $1`, [w.tenantId.a]),
      ).toHaveLength(0);
    });

    it("el tenant sale de la firma: los ids de A enviados con la firma de B se descartan y no mueven ningun contador", async () => {
      const res = await w.ingest("b", [impression([listingA])], "203.0.113.34");
      expect(res.status).toBe(204);
      expect(await impressionRows("a")).toEqual([]);
      expect(await impressionRows("b")).toEqual([]);
    });

    it("el dia del contador es el de Tenant.timezone: 23:30 en Cordoba cuenta para el dia anterior", async () => {
      w.h.clock.set("2026-11-14T02:30:00Z"); // 23:30 del 13
      await w.ingest("a", [impression([listingA])], "203.0.113.35");
      w.h.clock.set("2026-11-14T03:00:00Z"); // 00:00 del 14
      await w.ingest("a", [impression([listingA])], "203.0.113.36");
      expect(await impressionRows("a")).toEqual([
        { listingId: listingA, day: "2026-11-13", count: 1 },
        { listingId: listingA, day: "2026-11-14", count: 1 },
      ]);
      // La zona de B es otra: el mismo instante cae en otro dia sin tocar a A.
      await w.setTimezone("b", "Asia/Tokyo"); // UTC+9: las 03:00Z ya son las 12:00 del 14
      w.h.clock.set("2026-11-13T20:00:00Z"); // 05:00 del 14 en Tokio, 17:00 del 13 en Cordoba
      await w.ingest("b", [impression([listingB])], "203.0.113.37");
      expect(await impressionRows("b")).toEqual([
        { listingId: listingB, day: "2026-11-14", count: 1 },
      ]);
    });

    it("el contador no guarda nada del visitante (ni hash, ni IP, ni dispositivo)", async () => {
      const columns = await w.q<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = 'ListingImpressionDay' ORDER BY ordinal_position`,
      );
      expect(columns.map((c) => c.column_name)).toEqual([
        "tenantId",
        "listingId",
        "day",
        "count",
        "createdAt",
        "updatedAt",
      ]);
    });
  });

  describe("D34 · GET /metrics/listings/:id", () => {
    async function seedListing(): Promise<void> {
      const view = (at: string, extra: Record<string, unknown>) =>
        w.event("a", at, {
          eventType: "property_view",
          pageType: "listing",
          listingId: listingA,
          ...extra,
        });
      // Ana entra por Instagram (campania "verano"); Beto entra directo; Caro y Dani ven la ficha desde dentro del sitio.
      await view("2026-11-11T15:00:00Z", {
        visitor: "ana",
        channel: "organic_social",
        platform: "instagram",
        campaign: "verano",
      });
      await view("2026-11-12T15:00:00Z", { visitor: "beto", channel: "direct" });
      await view("2026-11-12T16:00:00Z", { visitor: "caro" });
      await view("2026-11-12T17:00:00Z", { visitor: "dani" });
      // Otra publicacion del mismo tenant y una fuera del rango: no cuentan.
      await w.event("a", "2026-11-12T15:30:00Z", {
        eventType: "property_view",
        pageType: "listing",
        listingId: randomUUID(),
        visitor: "eli",
      });
      await view("2026-11-05T15:00:00Z", { visitor: "ana" });
      // Apariciones por dia (hora de Cordoba), una fuera del rango.
      await w.q(
        `INSERT INTO "ListingImpressionDay" ("tenantId","listingId","day","count") VALUES
           ($1,$2,'2026-11-10',40), ($1,$2,'2026-11-11',25), ($1,$2,'2026-11-14',5), ($1,$2,'2026-11-04',999),
           ($3,$4,'2026-11-11',77)`,
        [w.tenantId.a, listingA, w.tenantId.b, listingB],
      );
      const lead = async (
        createdAt: string,
        channel: string | null,
        campaign: string | null,
        listingId = listingA,
      ) => {
        const unique = randomUUID().slice(0, 8);
        const [contact] = await w.q<{ id: string }>(
          `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,$2,$3) RETURNING "id"`,
          [w.tenantId.a, `Persona ${unique}`, `persona-${unique}@example.com`],
        );
        await w.q(
          `INSERT INTO "Lead" ("tenantId","contactId","listingId","status","source","channel","campaign","createdAt")
           VALUES ($1,$2,$3,'new',$4,$5,$6,$7)`,
          [
            w.tenantId.a,
            contact!.id,
            listingId,
            channel ? "form" : "manual_phone",
            channel,
            campaign,
            createdAt,
          ],
        );
      };
      await lead("2026-11-11T16:00:00Z", "organic_social", "verano");
      await lead("2026-11-12T18:00:00Z", null, null); // cargado a mano: sin atribucion
      await lead("2026-11-12T19:00:00Z", "direct", null);
      await lead("2026-11-12T19:30:00Z", "direct", null);
      await lead("2026-11-01T12:00:00Z", "direct", null); // fuera del rango
    }

    it("devuelve apariciones, vistas del detalle, unicos, consultas y el desglose por canal y campania (contrato de shared)", async () => {
      await seedListing();
      const dto = await listingMetrics(listingA);
      expect(dto).toMatchObject({
        listingId: listingA,
        searchImpressions: 70,
        detailViews: 4,
        uniqueVisitors: 4,
        leads: 4,
        range: { from: "2026-11-10", to: "2026-11-14", granularity: "day", timezone: CORDOBA },
      });
      expect(dto.range.hasPendingDays).toBeUndefined();
      expect(dto.byChannel).toEqual([
        // D42: las vistas sin canal cuentan como directo; el lead cargado a mano queda aparte (`null`).
        { channel: "direct", detailViews: 3, leads: 2 },
        { channel: "organic_social", detailViews: 1, leads: 1 },
        { channel: null, detailViews: 0, leads: 1 },
      ]);
      expect(dto.byCampaign).toEqual([
        { campaign: null, detailViews: 3, leads: 3 },
        { campaign: "verano", detailViews: 1, leads: 1 },
      ]);
    });

    it("tiempo real: un dia sin resumir ya cuenta, y al resumirlo el numero no cambia (MET-06)", async () => {
      await seedListing();
      w.h.clock.set("2026-11-15T05:00:00Z");
      const live = await listingMetrics(listingA, "from=2026-11-10&to=2026-11-14");
      expect(
        await w.q(`SELECT 1 FROM "MetricSummaryDay" WHERE "tenantId" = $1`, [w.tenantId.a]),
      ).toHaveLength(0);
      await w.summarize("2026-11-15T07:00:00Z");
      expect(
        (await w.q(`SELECT 1 FROM "MetricSummaryDay" WHERE "tenantId" = $1`, [w.tenantId.a]))
          .length,
      ).toBeGreaterThan(0);
      expect(await listingMetrics(listingA, "from=2026-11-10&to=2026-11-14")).toEqual(live);
    });

    it("una ingesta nueva aparece en la respuesta siguiente, sin esperar al cron", async () => {
      await w.ingest("a", [impression([listingA])], "203.0.113.41");
      await w.ingest(
        "a",
        [{ type: "property_view", pageType: "listing", locale: "es", listingId: listingA }],
        "203.0.113.42",
      );
      const dto = await listingMetrics(listingA, "preset=last_7_days");
      expect(dto).toMatchObject({
        searchImpressions: 1,
        detailViews: 1,
        uniqueVisitors: 1,
        leads: 0,
      });
    });

    it("la publicacion sin movimiento devuelve ceros y listas vacias (no 404)", async () => {
      const dto = await listingMetrics(listingA);
      expect(dto).toMatchObject({
        searchImpressions: 0,
        detailViews: 0,
        uniqueVisitors: 0,
        leads: 0,
        byChannel: [],
        byCampaign: [],
      });
    });

    it("el rango con `preset` o `from/to` valida igual que el resto; invalido: 422", async () => {
      for (const query of [
        "from=2026-11-14&to=2026-11-10",
        "from=2026-11-10",
        "preset=ayer",
        "preset=last_7_days&from=2026-11-10&to=2026-11-14",
      ]) {
        const res = await w.get("ownerA", `/api/v1/metrics/listings/${listingA}?${query}`);
        expect(res.status, query).toBe(422);
      }
    });

    it("todos los roles del tenant pueden leerla (D10), como el resto de las metricas", async () => {
      await seedListing();
      for (const user of ["ownerA", "adminA", "agentA"] as const) {
        expect((await listingMetrics(listingA, RANGE, user)).detailViews, user).toBe(4);
      }
    });

    it("sin sesion: 401", async () => {
      const { default: request } = await import("supertest");
      const res = await request(w.app).get(`/api/v1/metrics/listings/${listingA}?${RANGE}`);
      expect(res.status).toBe(401);
    });

    it("SEC-01 · una publicacion de otro tenant: 404 identico a un id inexistente, sin datos de B", async () => {
      await seedListing();
      const foreign = await w.get("ownerA", `/api/v1/metrics/listings/${listingB}?${RANGE}`);
      const missing = await w.get("ownerA", `/api/v1/metrics/listings/${randomUUID()}?${RANGE}`);
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(ApiErrorResponseSchema.parse(foreign.body).code).toBe(
        ApiErrorResponseSchema.parse(missing.body).code,
      );
      expect(JSON.stringify(foreign.body)).not.toContain(listingB);
      expect(JSON.stringify(foreign.body)).not.toContain("77");
      // Y al reves: B ve lo suyo, no lo de A.
      const own = await listingMetrics(listingB, RANGE, "ownerB");
      expect(own).toMatchObject({ searchImpressions: 77, detailViews: 0, leads: 0 });
      expect((await w.get("ownerB", `/api/v1/metrics/listings/${listingA}?${RANGE}`)).status).toBe(
        404,
      );
    });

    it("un id que no es UUID: 404/422 sin consultar la base", async () => {
      const res = await w.get("ownerA", `/api/v1/metrics/listings/xyz?${RANGE}`);
      expect([404, 422]).toContain(res.status);
    });

    it("D34 · la ingesta real atribuye property_view con signals a la campania de la entrada; sin signals cuenta como directo (D42; vivo == resumen)", async () => {
      const signals = { utm: { source: "instagram", medium: "social", campaign: "Verano" } };
      const view = (extra: Record<string, unknown> = {}) => ({
        type: "property_view",
        pageType: "listing",
        locale: "es",
        listingId: listingA,
        ...extra,
      });
      expect((await w.ingest("a", [view({ signals })], "203.0.113.51")).status).toBe(204);
      expect((await w.ingest("a", [view({ signals })], "203.0.113.52")).status).toBe(204);
      expect((await w.ingest("a", [view()], "203.0.113.53")).status).toBe(204);
      // Un page_view interno de la misma visita lleva las signals de la entrada, pero NO es una entrada: no suma a `entries`.
      expect(
        (
          await w.ingest(
            "a",
            [{ type: "page_view", pageType: "listing", locale: "es", entry: false, signals }],
            "203.0.113.54",
          )
        ).status,
      ).toBe(204);
      const expected = [
        { channel: "organic_social", detailViews: 2, leads: 0 },
        { channel: "direct", detailViews: 1, leads: 0 }, // D42: sin signals cuenta como directo
      ];
      const live = await listingMetrics(listingA, "preset=last_7_days");
      expect(live.byChannel).toEqual(expected);
      expect(live.byCampaign).toEqual([
        { campaign: "verano", detailViews: 2, leads: 0 },
        { campaign: null, detailViews: 1, leads: 0 },
      ]);
      const traffic = await w.get(
        "ownerA",
        "/api/v1/metrics/traffic?preset=last_7_days&groupBy=channel",
      );
      w.features.add("metrics.segmented");
      const trafficOk = await w.get(
        "ownerA",
        "/api/v1/metrics/traffic?preset=last_7_days&groupBy=channel",
      );
      expect(traffic.status === 200 || trafficOk.status === 200).toBe(true);
      expect(
        (
          trafficOk.body.data.rows as Array<{
            dimensions: { channel: string | null };
            entries: number;
          }>
        ).find((row) => row.dimensions.channel === "organic_social"),
      ).toMatchObject({ entries: 0 });

      // Resumen nocturno: el mismo numero.
      w.h.clock.set("2026-11-16T07:00:00Z");
      await w.summarize("2026-11-16T07:00:00Z");
      const summarized = await listingMetrics(listingA, "from=2026-11-14&to=2026-11-14");
      expect(summarized.byChannel).toEqual(expected);
      expect(summarized.byCampaign).toEqual(live.byCampaign);
    });

    it("tope de dias abiertos en vivo: mas viejos que MAX_LIVE_OPEN_DAYS no se calculan y se avisa con hasPendingDays", async () => {
      // Una vista por dia del 16/10 al 14/11 (30 dias) sin ningun resumen.
      for (let day = 0; day < 30; day++) {
        const at = new Date(Date.UTC(2026, 9, 16, 15) + day * 86_400_000).toISOString();
        await w.event("a", at, {
          eventType: "property_view",
          pageType: "listing",
          listingId: listingA,
          visitor: `v${String(day)}`,
        });
      }
      const dto = await listingMetrics(listingA, "from=2026-10-16&to=2026-11-14");
      expect(dto.range.hasPendingDays).toBe(true);
      expect(dto.detailViews).toBe(7);
      // Un rango corto, dentro del tope: sin aviso.
      const short = await listingMetrics(listingA, "from=2026-11-10&to=2026-11-14");
      expect(short.range.hasPendingDays).toBeUndefined();
      expect(short.detailViews).toBe(5);
    });
  });

  describe("rate limit de la lectura por publicacion", () => {
    it("pasado el limite por usuario, 429 (el mismo limite que el resto de las metricas)", async () => {
      const limited = await startMetricsPanelWorld({
        partitions: { from: "2026-11-10", to: "2026-11-10" },
        metrics: { readPerUserPerMinute: 2, readPerTenantPerMinute: 100 },
      });
      try {
        const url = `/api/v1/metrics/listings/${limited.h.seed.a.listingId}?${RANGE}`;
        expect((await limited.get("ownerA", url)).status).toBe(200);
        expect((await limited.get("ownerA", url)).status).toBe(200);
        const blocked = await limited.get("ownerA", url);
        expect(blocked.status).toBe(429);
        expect(blocked.headers["retry-after"]).toBeDefined();
        expect(
          (
            await limited.get(
              "ownerB",
              `/api/v1/metrics/listings/${limited.h.seed.b.listingId}?${RANGE}`,
            )
          ).status,
        ).toBe(200);
      } finally {
        await limited.close();
      }
    }, 240_000);
  });
});
