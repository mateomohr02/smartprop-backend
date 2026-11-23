import { randomUUID } from "node:crypto";
import {
  MetricRejectionsDtoSchema,
  MetricsLeadsDtoSchema,
  MetricsListingFunnelDtoSchema,
  MetricsOverviewDtoSchema,
  MetricsTrafficDtoSchema,
  UNMET_DEMAND_BASE_LIMIT,
  UnmetDemandDtoSchema,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  startMetricsPanelWorld,
  type MetricsPanelWorld,
} from "../../test-utils/metrics-panel-world.js";

const CORDOBA = "America/Argentina/Cordoba";
const NOW = "2026-11-14T12:00:00Z"; // 09:00 del 14 en Cordoba
const RANGE = "from=2026-11-10&to=2026-11-12";

interface LeadInput {
  tenant?: "a" | "b";
  createdAt: string;
  status?: string;
  source?: string;
  listingId?: string | null;
  channel?: string | null;
  platform?: string | null;
  campaign?: string | null;
  lostReason?: string | null;
  /** Segundos hasta la primera respuesta; `null` = sin respuesta. */
  firstResponseSeconds?: number | null;
  /** La primera respuesta fue la salida `new -> lost`. */
  newToLost?: boolean;
}

/**
 * Panel de metricas (M6-03, P1/P6, UC-09): `GET /metrics/overview|traffic|listings/:id/funnel|leads|searches/unmet|
 * rejections`. Postgres real con RLS, dos tenants, el job de resumen real y un `FeatureGate` falso que la prueba abre o
 * cierra. Cubre los DTOs contra `packages/shared`, el gating por plan, RT-12, los rangos y presets, los roles (D10) y que
 * un recurso de otro tenant es 404.
 */
describe("panel de metricas (M6-03)", () => {
  let w: MetricsPanelWorld;
  let listingA: string;
  let listingB: string;

  beforeAll(async () => {
    w = await startMetricsPanelWorld({ partitions: { from: "2026-11-01", to: "2026-11-20" } });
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

  const data = <T>(res: { body: { data: T } }): T => res.body.data;
  const all = (...keys: string[]) => keys.forEach((key) => w.features.add(key));
  const ALL_FEATURES = ["metrics.segmented", "metrics.funnel", "search.unmet.full"];

  async function lead(input: LeadInput): Promise<string> {
    const tenant = input.tenant ?? "a";
    const tenantId = w.tenantId[tenant];
    const unique = randomUUID().slice(0, 8);
    const [contact] = await w.q<{ id: string }>(
      `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,$2,$3) RETURNING "id"`,
      [tenantId, `Persona ${unique}`, `persona-${unique}@example.com`],
    );
    const status = input.status ?? "new";
    const created = new Date(input.createdAt);
    const first =
      input.firstResponseSeconds === undefined || input.firstResponseSeconds === null
        ? null
        : new Date(created.getTime() + input.firstResponseSeconds * 1000);
    const [row] = await w.q<{ id: string }>(
      `INSERT INTO "Lead" ("tenantId","contactId","listingId","status","lostReason","source","channel","platform","campaign",
         "firstResponseAt","createdAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING "id"`,
      [
        tenantId,
        contact!.id,
        input.listingId === undefined ? listingA : input.listingId,
        status,
        status === "lost" ? (input.lostReason ?? "price") : null,
        input.source ?? "form",
        input.channel ?? null,
        input.platform ?? null,
        input.campaign ?? null,
        first,
        input.createdAt,
      ],
    );
    if (first) {
      await w.q(
        `INSERT INTO "LeadActivity" ("tenantId","leadId","type","data","createdAt")
         VALUES ($1,$2,'status_change',$3::jsonb,$4)`,
        [
          tenantId,
          row!.id,
          JSON.stringify({ from: "new", to: input.newToLost ? "lost" : "contacted" }),
          first,
        ],
      );
    }
    return row!.id;
  }

  const visit = async (leadId: string, status: string, scheduledAt: string): Promise<void> => {
    await w.q(
      `INSERT INTO "Visit" ("tenantId","leadId","listingId","status","scheduledAt") VALUES ($1,$2,$3,$4,$5)`,
      [w.tenantId.a, leadId, listingA, status, scheduledAt],
    );
  };

  /** Escenario base de A (dias 10 a 12 en hora de Cordoba). */
  async function seedScenario(): Promise<void> {
    const at = (day: number, hour: number) =>
      `2026-11-${String(day)}T${String(hour).padStart(2, "0")}:00:00Z`;
    const entry = { channel: "organic_social", platform: "instagram", campaign: "bio_ig" };
    await w.event("a", at(10, 12), { visitor: "ana", ...entry });
    await w.event("a", at(10, 12), { visitor: "ana", pageType: "listing" });
    await w.event("a", at(10, 13), { visitor: "beto", channel: "direct" });
    await w.event("a", at(10, 14), {
      eventType: "property_view",
      pageType: "property_detail",
      listingId: listingA,
      visitor: "ana",
    });
    await w.event("a", at(10, 15), {
      eventType: "whatsapp_click",
      pageType: "property_detail",
      listingId: listingA,
      visitor: "ana",
    });
    await w.event("a", at(11, 12), {
      visitor: "caro",
      channel: "organic_search",
      platform: "google",
    });
    await w.event("a", at(11, 12), {
      visitor: "dani",
      channel: "organic_search",
      platform: "google",
    });
    await w.event("a", at(11, 13), {
      eventType: "property_view",
      pageType: "property_detail",
      listingId: listingA,
      visitor: "caro",
    });
    await w.event("a", at(11, 14), {
      eventType: "contact_click",
      pageType: "property_detail",
      listingId: listingA,
      visitor: "caro",
    });
    await w.event("a", at(11, 15), {
      eventType: "lead_submit",
      pageType: "property_detail",
      listingId: listingA,
      visitor: "caro",
    });
    await w.event("a", at(11, 16), {
      eventType: "post_view",
      pageType: "post_detail",
      postId: randomUUID(),
      visitor: "eve",
    });
    await w.event("a", at(11, 17), {
      eventType: "post_share",
      pageType: "post_detail",
      postId: randomUUID(),
      visitor: "eve",
    });
    await w.event("a", at(11, 18), {
      eventType: "section_view",
      pageType: "home",
      section: "hero",
      visitor: "caro",
    });
    // Leads: ganado (instagram), perdido directo (new -> lost, no cuenta como respuesta), contactado a los 10 min y abierto.
    await lead({
      createdAt: at(10, 15),
      status: "won",
      channel: "organic_social",
      platform: "instagram",
      campaign: "bio_ig",
      firstResponseSeconds: 300,
    });
    await lead({
      createdAt: at(11, 15),
      status: "lost",
      lostReason: "price",
      channel: "organic_search",
      platform: "google",
      firstResponseSeconds: 60,
      newToLost: true,
    });
    await lead({
      createdAt: at(11, 16),
      status: "contacted",
      source: "manual_whatsapp",
      firstResponseSeconds: 600,
    });
    await lead({ createdAt: at(12, 15), status: "new" });
    // Visitas de la publicacion: una agendada, una realizada y una cancelada.
    const [first] = await w.q<{ id: string }>(
      `SELECT "id" FROM "Lead" WHERE "tenantId" = $1 LIMIT 1`,
      [w.tenantId.a],
    );
    await visit(first!.id, "scheduled", at(12, 14));
    await visit(first!.id, "completed", at(11, 14));
    await visit(first!.id, "canceled", at(11, 15));
    await w.summarize(NOW);
  }

  describe("GET /metrics/overview", () => {
    it("devuelve los agregados del rango (visitas, unicos por dia, leads, intencion de contacto, blog, mas vistas) y respeta el DTO compartido", async () => {
      all(...ALL_FEATURES);
      await seedScenario();
      const res = await w.get("ownerA", `/api/v1/metrics/overview?${RANGE}`);
      expect(res.status).toBe(200);
      const dto = MetricsOverviewDtoSchema.parse(data(res));
      expect(dto.range).toEqual({
        from: "2026-11-10",
        to: "2026-11-12",
        granularity: "day",
        timezone: CORDOBA,
      });
      expect(dto.series).toEqual([
        { period: "2026-11-10", visits: 3, pageViews: 3, uniqueVisitors: 2, leads: 1 },
        { period: "2026-11-11", visits: 2, pageViews: 2, uniqueVisitors: 2, leads: 2 },
        { period: "2026-11-12", visits: 0, pageViews: 0, uniqueVisitors: 0, leads: 1 },
      ]);
      expect(dto.totals).toEqual({ visits: 5, pageViews: 5, uniqueVisitors: 4, leads: 4 });
      expect(dto.contactIntent).toEqual({
        whatsappClicks: 1,
        phoneClicks: 0,
        contactClicks: 1,
        leadSubmits: 1,
      });
      expect(dto.blog).toEqual({ postViews: 1, postShares: 1 });
      expect(dto.topListings).toEqual([
        { listingId: listingA, title: expect.anything(), views: 2 },
      ]);
      expect(dto.access).toEqual({ segmented: true, funnel: true, unmetFull: true });
    });

    it("granularidad semanal (desde el lunes) y mensual suman los dias del periodo", async () => {
      await seedScenario();
      const week = MetricsOverviewDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/overview?${RANGE}&granularity=week`)),
      );
      // 10/11/2026 es martes: la semana empieza el lunes 9.
      expect(week.series).toEqual([
        { period: "2026-11-09", visits: 5, pageViews: 5, uniqueVisitors: 4, leads: 4 },
      ]);
      const month = MetricsOverviewDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/overview?${RANGE}&granularity=month`)),
      );
      expect(month.series).toEqual([
        { period: "2026-11-01", visits: 5, pageViews: 5, uniqueVisitors: 4, leads: 4 },
      ]);
    });

    it("los leads se cuentan por dia LOCAL del tenant (un lead de las 23:30 locales es de ese dia)", async () => {
      // 02:30Z del 13 = 23:30 del 12 en Cordoba.
      await lead({ createdAt: "2026-11-13T02:30:00Z" });
      await w.event("a", "2026-11-12T12:00:00Z");
      await w.summarize(NOW);
      const dto = MetricsOverviewDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/overview?${RANGE}`)),
      );
      expect(dto.series.find((p) => p.period === "2026-11-12")!.leads).toBe(1);
      expect(dto.series.find((p) => p.period === "2026-11-13")).toBeUndefined();
    });

    it("presets: `preset=last_7_days` se resuelve con la zona del tenant y el reloj (hoy = 14/11)", async () => {
      await seedScenario();
      const dto = MetricsOverviewDtoSchema.parse(
        data(await w.get("ownerA", "/api/v1/metrics/overview?preset=last_7_days")),
      );
      expect(dto.range).toMatchObject({ from: "2026-11-08", to: "2026-11-14", timezone: CORDOBA });
      expect(dto.totals.pageViews).toBe(5);
      // Cerca de la medianoche el "hoy" cambia con la zona: a las 02:30Z del 15 en Cordoba todavia es el 14.
      w.h.clock.set("2026-11-15T02:30:00Z");
      const late = MetricsOverviewDtoSchema.parse(
        data(await w.get("ownerA", "/api/v1/metrics/overview?preset=last_30_days")),
      );
      expect(late.range.to).toBe("2026-11-14");
    });

    it("un rango o preset invalido es 422 (de > hasta, mas de 366 dias, preset y fechas a la vez, preset desconocido)", async () => {
      for (const query of [
        "from=2026-11-12&to=2026-11-10",
        "from=2025-01-01&to=2026-11-10",
        "from=2026-11-10",
        "from=no-es-fecha&to=2026-11-10",
        "preset=last_30_days&from=2026-11-01&to=2026-11-10",
        "preset=ultimo_siglo",
        "from=2026-11-10&to=2026-11-12&granularity=hourly",
      ]) {
        const res = await w.get("ownerA", `/api/v1/metrics/overview?${query}`);
        expect(res.status, query).toBe(422);
      }
    });

    it("sin la sesion es 401; el agente y el admin tambien ven las metricas (D10)", async () => {
      expect((await request(w.app).get(`/api/v1/metrics/overview?${RANGE}`)).status).toBe(401);
      for (const user of ["adminA", "agentA"] as const) {
        expect((await w.get(user, `/api/v1/metrics/overview?${RANGE}`)).status, user).toBe(200);
      }
      expect((await w.get("inactiveA", `/api/v1/metrics/overview?${RANGE}`)).status).toBe(401);
    });

    it("el panel solo ve su tenant: los datos de B no aparecen en A", async () => {
      await seedScenario();
      await w.event("b", "2026-11-10T12:00:00Z", { visitor: "otro" });
      await lead({ tenant: "b", createdAt: "2026-11-10T15:00:00Z", listingId: listingB });
      await w.summarize(NOW);
      const a = MetricsOverviewDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/overview?${RANGE}`)),
      );
      const b = MetricsOverviewDtoSchema.parse(
        data(await w.get("ownerB", `/api/v1/metrics/overview?${RANGE}`)),
      );
      expect(a.totals).toEqual({ visits: 5, pageViews: 5, uniqueVisitors: 4, leads: 4 });
      expect(b.totals).toEqual({ visits: 1, pageViews: 1, uniqueVisitors: 1, leads: 1 });
    });

    it("no expone datos personales ni el hash del visitante", async () => {
      all(...ALL_FEATURES);
      await seedScenario();
      for (const path of [
        `/api/v1/metrics/overview?${RANGE}`,
        `/api/v1/metrics/traffic?${RANGE}&groupBy=channel`,
        `/api/v1/metrics/leads?${RANGE}`,
        `/api/v1/metrics/listings/${listingA}/funnel?${RANGE}`,
        `/api/v1/metrics/searches/unmet?${RANGE}`,
        `/api/v1/metrics/rejections?${RANGE}`,
      ]) {
        const text = JSON.stringify((await w.get("ownerA", path)).body);
        expect(text, path).not.toMatch(/[0-9a-f]{64}/); // hash diario
        expect(text, path).not.toMatch(/@example\.com|visitorDayHash|tenantId|203\.0\.113/);
      }
    });
  });

  describe("GET /metrics/traffic (metrics.segmented)", () => {
    it("sin la feature del plan es 403 FEATURE_NOT_AVAILABLE", async () => {
      await seedScenario();
      const res = await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=channel`);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("FEATURE_NOT_AVAILABLE");
    });

    it("agrupa por canal con visitas, unicos, entradas, leads y ganados (los leads sin canal van en 'sin dato')", async () => {
      all("metrics.segmented");
      await seedScenario();
      const dto = MetricsTrafficDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=channel`)),
      );
      expect(dto.groupBy).toEqual(["channel"]);
      expect(dto.hiddenCells).toBe(0);
      const row = (channel: string | null) =>
        dto.rows.find((r) => r.dimensions.channel === channel);
      expect(row("organic_social")).toMatchObject({
        pageViews: 1,
        entries: 1,
        uniqueVisitors: 1,
        leads: 1,
        won: 1,
      });
      expect(row("organic_search")).toMatchObject({
        pageViews: 2,
        entries: 2,
        uniqueVisitors: 2,
        leads: 1,
        won: 0,
      });
      expect(row("direct")).toMatchObject({ pageViews: 1, entries: 1, leads: 0, won: 0 });
      // La pagina vista de `ana` en la lista no es entrada: no lleva canal.
      expect(row(null)).toMatchObject({ pageViews: 1, entries: 0, leads: 2, won: 0 });
      // Orden: mas visitas primero.
      expect(dto.rows.map((r) => r.pageViews)).toEqual(
        [...dto.rows.map((r) => r.pageViews)].sort((a, b) => b - a),
      );
    });

    it("dimensiones que el lead no conoce (dispositivo, geografia) devuelven leads y ganados en null", async () => {
      all("metrics.segmented");
      await seedScenario();
      const dto = MetricsTrafficDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=device`)),
      );
      expect(dto.rows.every((r) => r.leads === null && r.won === null)).toBe(true);
    });

    it("con `section` cuenta las vistas de bloque (section_view)", async () => {
      all("metrics.segmented");
      await seedScenario();
      const dto = MetricsTrafficDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=section`)),
      );
      expect(dto.rows).toHaveLength(1);
      expect(dto.rows[0]).toMatchObject({
        dimensions: { section: "hero" },
        pageViews: 1,
        leads: null,
      });
    });

    it("topea la cardinalidad de campanias: las menos frecuentes se agrupan en '(otros)'", async () => {
      all("metrics.segmented");
      for (let i = 0; i < 25; i += 1) {
        // La campania `c00` es la mas visitada; cada una de las siguientes tiene una visita menos o igual.
        for (let n = 0; n <= 25 - i; n += 1) {
          await w.event("a", `2026-11-10T1${String(n % 10)}:00:00Z`, {
            visitor: `v-${String(i)}-${String(n)}`,
            channel: "organic_social",
            campaign: `c${String(i).padStart(2, "0")}`,
          });
        }
      }
      await w.summarize(NOW);
      const dto = MetricsTrafficDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=campaign&limit=200`)),
      );
      const campaigns = dto.rows.map((r) => r.dimensions.campaign);
      expect(campaigns).toHaveLength(21);
      expect(campaigns).toContain("(otros)");
      expect(campaigns).toContain("c00");
      expect(campaigns).not.toContain("c24");
      const others = dto.rows.find((r) => r.dimensions.campaign === "(otros)")!;
      expect(others.pageViews).toBeGreaterThan(0);
      // Nada se pierde: la suma de las filas es el total de visitas.
      const sum = dto.rows.reduce((n, r) => n + r.pageViews, 0);
      const expected = Array.from({ length: 25 }, (_, i) => 26 - i).reduce((n, v) => n + v, 0);
      expect(sum).toBe(expected);
    });

    it("`limit` recorta las filas y la query se valida (dimension desconocida, repetida, mas de 3, limit fuera de rango)", async () => {
      all("metrics.segmented");
      await seedScenario();
      const limited = MetricsTrafficDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=channel&limit=1`)),
      );
      expect(limited.rows).toHaveLength(1);
      for (const query of [
        "groupBy=nope",
        "groupBy=channel,channel",
        "groupBy=channel,platform,campaign,device",
        "groupBy=channel&limit=0",
        "groupBy=channel&limit=1000",
        "",
      ]) {
        expect(
          (await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&${query}`)).status,
          query,
        ).toBe(422);
      }
    });

    it("RT-12: al cruzar geografia con otra dimension se QUITAN las celdas con menos de 3 visitantes unicos y se informa cuantas", async () => {
      all("metrics.segmented");
      const at = "2026-11-10T12:00:00Z";
      // Region S: 3 visitantes distintos (visible). Region X: 2 (oculta).
      for (const v of ["s1", "s2", "s3"]) await w.event("a", at, { visitor: v, region: "S" });
      for (const v of ["x1", "x2"]) await w.event("a", at, { visitor: v, region: "X" });
      await w.summarize(NOW);
      const crossed = MetricsTrafficDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=region,device`)),
      );
      expect(crossed.rows.map((r) => r.dimensions.region)).toEqual(["S"]);
      expect(crossed.hiddenCells).toBe(1);
      // Sin cruce no rige RT-12 (solo geografia): se ven todas.
      const plain = MetricsTrafficDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=region`)),
      );
      expect(plain.rows.map((r) => r.dimensions.region).sort()).toEqual(["S", "X"]);
      expect(plain.hiddenCells).toBe(0);
    });

    it("RT-12: un solo visitante que ve 3 tipos de pagina NO pasa el corte aunque la suma de sus filas sea 3 (cota inferior de unicos)", async () => {
      all("metrics.segmented");
      const at = "2026-11-10T12:00:00Z";
      for (const pageType of ["home", "listing", "services"]) {
        await w.event("a", at, { visitor: "unico", region: "Z", pageType });
      }
      for (const v of ["s1", "s2", "s3"]) await w.event("a", at, { visitor: v, region: "S" });
      await w.summarize(NOW);
      const dto = MetricsTrafficDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=region,device`)),
      );
      expect(dto.rows.map((r) => r.dimensions.region)).toEqual(["S"]);
      expect(dto.hiddenCells).toBe(1);
    });

    it("RT-12 por dia: celdas-dia chicas que sumadas pasarian el umbral NO aparecen en ningun rango (ni se deducen restando rangos)", async () => {
      all("metrics.segmented");
      // Region S: 2 visitantes el dia 10 y 1 el dia 11 (3 en total: antes pasaba el corte al consultar el rango entero).
      for (const v of ["s1", "s2"])
        await w.event("a", "2026-11-10T12:00:00Z", { visitor: v, region: "S" });
      await w.event("a", "2026-11-11T12:00:00Z", { visitor: "s3", region: "S" });
      // Region R: 3 visitantes cada dia (visible todos los dias).
      for (const day of ["10", "11"]) {
        for (const v of ["r1", "r2", "r3"]) {
          await w.event("a", `2026-11-${day}T13:00:00Z`, { visitor: `${v}-${day}`, region: "R" });
        }
      }
      await w.summarize(NOW);
      const query = async (range: string) =>
        MetricsTrafficDtoSchema.parse(
          data(await w.get("ownerA", `/api/v1/metrics/traffic?${range}&groupBy=region,device`)),
        );
      for (const range of [
        "from=2026-11-10&to=2026-11-10",
        "from=2026-11-11&to=2026-11-11",
        "from=2026-11-10&to=2026-11-11",
        "from=2026-11-10&to=2026-11-12",
      ]) {
        const dto = await query(range);
        expect(
          dto.rows.map((r) => r.dimensions.region),
          range,
        ).toEqual(["R"]);
        expect(dto.hiddenCells, range).toBe(1);
      }
      // R se suma dia a dia (6 visitas en el rango entero) y nada de S entra en ninguna suma.
      expect((await query("from=2026-11-10&to=2026-11-11")).rows[0]!.pageViews).toBe(6);
      // Con un preset ocurre lo mismo (el rango no se puede elegir para esquivar el corte).
      const preset = MetricsTrafficDtoSchema.parse(
        data(
          await w.get("ownerA", "/api/v1/metrics/traffic?preset=last_7_days&groupBy=region,device"),
        ),
      );
      expect(preset.rows.map((r) => r.dimensions.region)).toEqual(["R"]);
    });

    it("RT-12 por dia: una celda visible un dia y chica otro solo suma el dia visible (restar rangos no revela el dia chico)", async () => {
      all("metrics.segmented");
      for (const v of ["a1", "a2", "a3"])
        await w.event("a", "2026-11-10T12:00:00Z", { visitor: v, region: "S" });
      for (const v of ["b1", "b2"])
        await w.event("a", "2026-11-11T12:00:00Z", { visitor: v, region: "S" });
      await w.summarize(NOW);
      const views = async (range: string) =>
        MetricsTrafficDtoSchema.parse(
          data(await w.get("ownerA", `/api/v1/metrics/traffic?${range}&groupBy=region,device`)),
        ).rows.map((r) => r.pageViews);
      expect(await views("from=2026-11-10&to=2026-11-10")).toEqual([3]);
      expect(await views("from=2026-11-11&to=2026-11-11")).toEqual([]);
      // El rango de los dos dias da lo mismo que el primero: la diferencia es 0 y no dice nada del dia chico.
      expect(await views("from=2026-11-10&to=2026-11-11")).toEqual([3]);
    });

    it("`hiddenCells` nunca da el conteo exacto: con muchas celdas ocultas vale 1", async () => {
      all("metrics.segmented");
      for (const region of ["A", "B", "C", "D", "E"]) {
        await w.event("a", "2026-11-10T12:00:00Z", { visitor: `solo-${region}`, region });
      }
      await w.summarize(NOW);
      const raw = data<Record<string, unknown>>(
        await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=region,device`),
      );
      const dto = MetricsTrafficDtoSchema.parse(raw);
      expect(dto.rows).toEqual([]);
      expect(dto.hiddenCells).toBe(1);
      // M6-05: la API manda `hasHiddenCells` (campo del contrato) junto al `hiddenCells` deprecado (expand), no solo el derivado.
      expect(raw.hasHiddenCells).toBe(true);
      expect(raw.hiddenCells).toBe(1);
    });

    it("M6-05: `hasHiddenCells` es false (y `hiddenCells` 0) si no se oculta nada, en la respuesta cruda", async () => {
      all("metrics.segmented");
      for (const v of ["s1", "s2", "s3"]) {
        await w.event("a", "2026-11-10T12:00:00Z", { visitor: v, region: "S" });
      }
      await w.summarize(NOW);
      const raw = data<Record<string, unknown>>(
        await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=region,device`),
      );
      expect(raw.hasHiddenCells).toBe(false);
      expect(raw.hiddenCells).toBe(0);
      expect(MetricsTrafficDtoSchema.parse(raw).hasHiddenCells).toBe(false);
    });

    it("RT-12: pais + dispositivo tambien cruza geografia; sin geografia (canal + dispositivo) no se oculta nada", async () => {
      all("metrics.segmented");
      await w.event("a", "2026-11-10T12:00:00Z", {
        visitor: "solo",
        country: "BR",
        channel: "direct",
      });
      await w.summarize(NOW);
      const geo = MetricsTrafficDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=country,device`)),
      );
      expect(geo.rows).toEqual([]);
      expect(geo.hiddenCells).toBe(1);
      const noGeo = MetricsTrafficDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/traffic?${RANGE}&groupBy=channel,device`)),
      );
      expect(noGeo.rows).toHaveLength(1);
      expect(noGeo.hiddenCells).toBe(0);
    });
  });

  describe("GET /metrics/listings/:id/funnel (metrics.funnel)", () => {
    beforeEach(async () => {
      await w.q(
        `UPDATE "Listing" SET "status" = 'published', "publishedAt" = '2026-11-04T15:00:00Z', "closedAt" = NULL, "closedReason" = NULL
         WHERE "id" = $1`,
        [listingA],
      );
    });

    it("sin la feature del plan es 403", async () => {
      const res = await w.get("ownerA", `/api/v1/metrics/listings/${listingA}/funnel?${RANGE}`);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("FEATURE_NOT_AVAILABLE");
    });

    it("vistas -> interacciones -> leads -> visitas -> ganados, mas los dias en el mercado", async () => {
      all("metrics.funnel");
      await seedScenario();
      const dto = MetricsListingFunnelDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/listings/${listingA}/funnel?${RANGE}`)),
      );
      expect(dto).toMatchObject({
        listingId: listingA,
        views: 2,
        interactions: { whatsappClicks: 1, phoneClicks: 0, contactClicks: 1, shares: 0, total: 2 },
        leads: 4,
        visitsScheduled: 2, // agendada + realizada (la cancelada no cuenta)
        visitsCompleted: 1,
        won: 1,
        daysOnMarket: 10, // 4/11 -> 14/11, dias de calendario del tenant
      });
    });

    /** Publicacion nueva de A (propiedad propia) en el estado pedido; las cerradas no se pueden tocar despues. */
    async function freshListing(status: "draft" | "closed"): Promise<string> {
      const [property] = await w.q<{ id: string }>(
        `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,'Calle M6 1') RETURNING "id"`,
        [w.tenantId.a, w.h.seed.catalog.propertyTypeId],
      );
      const [listing] = await w.q<{ id: string }>(
        `INSERT INTO "Listing" ("tenantId","propertyId","operation","status","priceAmount","priceCurrency")
         VALUES ($1,$2,'rent','draft',100000,'ARS') RETURNING "id"`,
        [w.tenantId.a, property!.id],
      );
      if (status === "closed") {
        await w.q(
          `UPDATE "Listing" SET "status" = 'published', "publishedAt" = '2026-11-04T15:00:00Z' WHERE "id" = $1`,
          [listing!.id],
        );
        await w.q(
          `UPDATE "Listing" SET "status" = 'closed', "closedReason" = 'rented', "closedAt" = '2026-11-09T15:00:00Z' WHERE "id" = $1`,
          [listing!.id],
        );
      }
      return listing!.id;
    }

    it("una publicacion cerrada cuenta los dias hasta el cierre", async () => {
      all("metrics.funnel");
      const closed = await freshListing("closed");
      const dto = MetricsListingFunnelDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/listings/${closed}/funnel?${RANGE}`)),
      );
      expect(dto.daysOnMarket).toBe(5);
    });

    it("una publicacion nunca publicada: daysOnMarket null y todo en cero", async () => {
      all("metrics.funnel");
      const draft = await freshListing("draft");
      const dto = MetricsListingFunnelDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/listings/${draft}/funnel?${RANGE}`)),
      );
      expect(dto).toMatchObject({ views: 0, leads: 0, visitsScheduled: 0, daysOnMarket: null });
    });

    it("la publicacion de OTRO tenant es 404 (igual que un id inexistente), nunca 403", async () => {
      all("metrics.funnel");
      const foreign = await w.get("ownerA", `/api/v1/metrics/listings/${listingB}/funnel?${RANGE}`);
      const missing = await w.get(
        "ownerA",
        `/api/v1/metrics/listings/${randomUUID()}/funnel?${RANGE}`,
      );
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
    });

    it("un id que no es UUID y un rango invalido no llegan a la consulta", async () => {
      all("metrics.funnel");
      expect(
        (await w.get("ownerA", `/api/v1/metrics/listings/xyz/funnel?${RANGE}`)).status,
      ).toBeGreaterThanOrEqual(400);
      expect(
        (
          await w.get(
            "ownerA",
            `/api/v1/metrics/listings/${listingA}/funnel?from=2026-11-12&to=2026-11-10`,
          )
        ).status,
      ).toBe(422);
    });
  });

  describe("GET /metrics/leads", () => {
    it("cuenta recibidos, abiertos, ganados, perdidos y por origen; sin metrics.funnel el tiempo de respuesta y los motivos van en null", async () => {
      await seedScenario();
      const dto = MetricsLeadsDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/leads?${RANGE}`)),
      );
      expect(dto.totals).toEqual({ received: 4, open: 2, won: 1, lost: 1 });
      expect(dto.bySource).toEqual([
        { source: "form", count: 3 },
        { source: "manual_whatsapp", count: 1 },
      ]);
      expect(dto.firstResponse).toBeNull();
      expect(dto.lostReasons).toBeNull();
      expect(dto.access).toEqual({ segmented: false, funnel: false, unmetFull: false });
    });

    it("con metrics.funnel: el tiempo de primera respuesta EXCLUYE las salidas new -> lost y los motivos de perdida se cuentan", async () => {
      all("metrics.funnel");
      await seedScenario();
      const dto = MetricsLeadsDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/leads?${RANGE}`)),
      );
      // Respondidos: ganado (300 s) y contactado (600 s). El perdido directo (60 s, new -> lost) no entra.
      expect(dto.firstResponse).toEqual({ sampleSize: 2, averageSeconds: 450, medianSeconds: 450 });
      expect(dto.lostReasons).toEqual([{ reason: "price", count: 1 }]);
    });

    it("sin leads en el rango: totales en cero y muestra vacia", async () => {
      all("metrics.funnel");
      const dto = MetricsLeadsDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/leads?${RANGE}`)),
      );
      expect(dto.totals).toEqual({ received: 0, open: 0, won: 0, lost: 0 });
      expect(dto.firstResponse).toEqual({
        sampleSize: 0,
        averageSeconds: null,
        medianSeconds: null,
      });
      expect(dto.lostReasons).toEqual([]);
    });
  });

  describe("GET /metrics/searches/unmet", () => {
    async function seedSearches(count: number): Promise<void> {
      const [type] = await w.q<{ slug: string }>(
        `SELECT "slug" FROM "PropertyType" WHERE "id" = $1`,
        [w.h.seed.catalog.propertyTypeId],
      );
      const [locality] = await w.q<{ slug: string }>(
        `SELECT "slug" FROM "Locality" WHERE "id" = $1`,
        [w.w.geo.localityId],
      );
      const at = "2026-11-11T12:00:00Z";
      for (let i = 1; i <= count; i += 1) {
        // La combinacion `i` tiene `i` busquedas sin resultados (rango de dormitorios y precio distintos por combinacion).
        for (let n = 0; n < i; n += 1) {
          await w.search("a", at, {
            // 8 combinaciones distintas (operacion x dormitorios); el precio cae en el mismo rango.
            operation: i <= 4 ? "rent" : "sale",
            propertyType: type!.slug,
            locality: locality!.slug,
            currency: "USD",
            priceMax: 8_000_000,
            bedrooms: ((i - 1) % 4) + 1,
            resultCount: 0,
            visitor: `u${String(i)}-${String(n)}`,
          });
        }
      }
      await w.search("a", at, { resultCount: 9, visitor: "con-resultados" }); // no cuenta como insatisfecha
      await w.summarize(NOW);
    }

    it("sin search.unmet.full solo el top 5, sin paginas, de mayor a menor", async () => {
      await seedSearches(8);
      const dto = UnmetDemandDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/searches/unmet?${RANGE}&page=2&pageSize=2`)),
      );
      expect(dto.isLimited).toBe(true);
      expect(dto.limit).toBe(UNMET_DEMAND_BASE_LIMIT);
      expect(dto.page).toBe(1);
      expect(dto.pageSize).toBe(UNMET_DEMAND_BASE_LIMIT);
      expect(dto.items).toHaveLength(5);
      expect(dto.total).toBe(8);
      expect(dto.items.map((i) => i.zeroResults)).toEqual([8, 7, 6, 5, 4]);
    });

    it("con search.unmet.full: detalle completo y paginado, con nombres resueltos y rango de precio", async () => {
      all("search.unmet.full");
      await seedSearches(8);
      const first = UnmetDemandDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/searches/unmet?${RANGE}&page=1&pageSize=5`)),
      );
      const second = UnmetDemandDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/searches/unmet?${RANGE}&page=2&pageSize=5`)),
      );
      expect(first).toMatchObject({
        isLimited: false,
        limit: null,
        total: 8,
        page: 1,
        pageSize: 5,
      });
      expect(first.items).toHaveLength(5);
      expect(second.items.map((i) => i.zeroResults)).toEqual([3, 2, 1]);
      const top = first.items[0]!;
      expect(top.propertyType).toMatchObject({ name: expect.any(String) });
      expect(top.location).toMatchObject({ kind: "locality", name: expect.any(String) });
      expect(top.price).toMatchObject({ currency: "USD" });
      expect(top.searches).toBe(8);
    });

    it("sin busquedas sin resultado: lista vacia", async () => {
      all("search.unmet.full");
      const dto = UnmetDemandDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/searches/unmet?${RANGE}`)),
      );
      expect(dto).toMatchObject({ items: [], total: 0 });
    });

    it("un barrio fusionado (alias) cuenta bajo su destino al leer", async () => {
      all("search.unmet.full");
      const [loc] = await w.q<{ slug: string }>(`SELECT "slug" FROM "Locality" WHERE "id" = $1`, [
        w.w.geo.localityId,
      ]);
      const [target] = await w.q<{ id: string }>(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus") VALUES ($1,'m6-destino','Destino M6','approved') RETURNING "id"`,
        [w.w.geo.localityId],
      );
      await w.q(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus") VALUES ($1,'m6-origen','Origen M6','approved')`,
        [w.w.geo.localityId],
      );
      const at = "2026-11-11T12:00:00Z";
      await w.search("a", at, {
        locality: loc!.slug,
        neighborhood: "m6-origen",
        resultCount: 0,
        visitor: "n1",
      });
      await w.summarize(NOW);
      // La fusion llega DESPUES de resumir: el origen pasa a ser alias del destino.
      await w.q(`UPDATE "Neighborhood" SET "aliasOfId" = $1 WHERE "slug" = 'm6-origen'`, [
        target!.id,
      ]);
      const dto = UnmetDemandDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/searches/unmet?${RANGE}`)),
      );
      expect(dto.items[0]!.location).toMatchObject({
        kind: "neighborhood",
        id: target!.id,
        name: "Destino M6",
      });
    });
  });

  describe("GET /metrics/rejections", () => {
    it("devuelve los descartes por dia UTC y motivo del tenant, incluidos los motivos del formulario de leads", async () => {
      const day = "2026-11-11";
      await w.q(
        `INSERT INTO "MetricRejection" ("tenantId","day","reason","layer","count") VALUES
           ($1,$2,'bot_user_agent',3,7), ($1,$2,'duplicate',NULL,2), ($1,$2,'lead_honeypot',NULL,4), ($3,$2,'bot_user_agent',3,99)`,
        [w.tenantId.a, day, w.tenantId.b],
      );
      const dto = MetricRejectionsDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/rejections?${RANGE}`)),
      );
      expect(dto.rows).toEqual([
        { day, reason: "bot_user_agent", count: 7 },
        { day, reason: "duplicate", count: 2 },
        { day, reason: "lead_honeypot", count: 4 },
      ]);
    });

    it("fuera del rango no hay filas", async () => {
      await w.q(
        `INSERT INTO "MetricRejection" ("tenantId","day","reason","layer","count") VALUES ($1,'2026-10-01','duplicate',NULL,2)`,
        [w.tenantId.a],
      );
      const dto = MetricRejectionsDtoSchema.parse(
        data(await w.get("ownerA", `/api/v1/metrics/rejections?${RANGE}`)),
      );
      expect(dto.rows).toEqual([]);
    });
  });

  describe("rate limit de las lecturas", () => {
    it("pasado el limite por usuario, 429; el otro tenant no se ve afectado", async () => {
      const limited = await startMetricsPanelWorld({
        partitions: { from: "2026-11-10", to: "2026-11-10" },
        metrics: { readPerUserPerMinute: 2, readPerTenantPerMinute: 100 },
      });
      try {
        const url = `/api/v1/metrics/overview?${RANGE}`;
        expect((await limited.get("ownerA", url)).status).toBe(200);
        expect((await limited.get("ownerA", url)).status).toBe(200);
        const blocked = await limited.get("ownerA", url);
        expect(blocked.status).toBe(429);
        expect(blocked.headers["retry-after"]).toBeDefined();
        expect((await limited.get("ownerB", url)).status).toBe(200);
      } finally {
        await limited.close();
      }
    }, 240_000);
  });
});
