import { randomUUID } from "node:crypto";
import {
  ApiErrorResponseSchema,
  IngestRequestSchema,
  MAX_EVENTS_PER_BATCH,
  METRIC_REJECTION_LAYER,
  PublicSearchEventSchema,
  UTM_PLACEMENT_PARAMS,
} from "@smartprop/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BOT_UA,
  HUMAN_UA,
  VISITOR_IP,
  startMetricsWorld,
  type MetricsWorld,
  type TenantKey,
} from "../../test-utils/metrics-world.js";

const EVENTS = "/api/v1/public/events";
const SEARCHES = "/api/v1/public/searches";

interface EventRow {
  eventType: string;
  pageType: string | null;
  section: string | null;
  listingId: string | null;
  channel: string | null;
  platform: string | null;
  campaign: string | null;
  device: string;
  locale: string;
  country: string | null;
  region: string | null;
  visitorDayHash: string;
  day: string;
  part: string;
}

interface RejectionRow {
  reason: string;
  layer: number | null;
  count: number;
  day: string;
}

const pageView = (extra: Record<string, unknown> = {}) => ({
  type: "page_view",
  pageType: "home",
  locale: "es",
  ...extra,
});

/**
 * Ingesta de metricas (M6-02, L05): `POST /public/events` y `/public/searches`. Postgres real con RLS (rol
 * `app`), dos tenants, pedidos firmados con HMAC incluida la IP del visitante. Cubre MET-01..03, las seis
 * capas anti-bots y que la IP no se guarde en ninguna tabla ni en el log.
 */
describe("ingesta de metricas (M6-02)", () => {
  let w: MetricsWorld;
  beforeAll(async () => {
    w = await startMetricsWorld();
  }, 240_000);
  beforeEach(async () => {
    await w.clearMetrics();
    w.h.clock.set("2026-11-11T12:00:00Z");
  });
  afterAll(async () => {
    await w?.close();
  });

  const events = async (tenant: TenantKey = "a"): Promise<EventRow[]> =>
    (
      await w.h.migrator.query<EventRow>(
        `SELECT "eventType","pageType","section","listingId","channel","platform","campaign","device","locale",
                "country","region","visitorDayHash","day"::text AS "day", (SELECT relname FROM pg_class WHERE oid = e.tableoid)::text AS "part"
         FROM "MetricEvent" e WHERE "tenantId" = $1 ORDER BY "occurredAt","eventType","pageType"`,
        [w.tenantId[tenant]],
      )
    ).rows;
  const rejections = async (tenant: TenantKey = "a"): Promise<RejectionRow[]> =>
    (
      await w.h.migrator.query<RejectionRow>(
        `SELECT "reason","layer","count","day"::text AS "day" FROM "MetricRejection"
         WHERE "tenantId" = $1 ORDER BY "day","reason"`,
        [w.tenantId[tenant]],
      )
    ).rows;
  const rejectionMap = async (tenant: TenantKey = "a"): Promise<Record<string, number>> =>
    Object.fromEntries((await rejections(tenant)).map((r) => [r.reason, r.count]));

  describe("camino feliz y contrato", () => {
    it("204 sin cuerpo, el evento queda con su dia UTC, dispositivo, geografia y hash diario", async () => {
      const body = {
        events: [pageView()],
        context: { userAgent: HUMAN_UA, country: "AR", region: "S" },
      };
      expect(IngestRequestSchema.safeParse(body).success).toBe(true);
      const res = await w.post(EVENTS, body);
      expect(res.status).toBe(204);
      expect(res.text).toBe("");
      const rows = await events();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        eventType: "page_view",
        pageType: "home",
        device: "mobile",
        locale: "es",
        country: "AR",
        region: "S",
        channel: null,
        day: "2026-11-11",
        part: "MetricEvent_20261111",
      });
      expect(rows[0]!.visitorDayHash).toMatch(/^[0-9a-f]{64}$/);
      expect(await rejections()).toEqual([]);
    });

    it("un lote de 20 eventos distintos se guarda completo; mas de 20 es un payload invalido", async () => {
      const lote = Array.from({ length: MAX_EVENTS_PER_BATCH }, () => ({
        type: "property_view",
        pageType: "property_detail",
        listingId: randomUUID(),
        locale: "es",
      }));
      expect((await w.postEvents(lote)).status).toBe(204);
      expect(await events()).toHaveLength(MAX_EVENTS_PER_BATCH);
      const demasiados = [...lote, pageView()];
      expect((await w.postEvents(demasiados)).status).toBe(204);
      expect(await events()).toHaveLength(MAX_EVENTS_PER_BATCH);
      expect(await rejectionMap()).toEqual({ invalid_payload: 1 });
    });

    it("el mismo visitante del mismo dia tiene el mismo hash; otra IP o otro dia, otro hash", async () => {
      await w.postEvents([pageView()]);
      await w.postEvents([pageView({ pageType: "contact" })]);
      await w.postEvents([pageView({ pageType: "about" })], { clientIp: "198.51.100.5" });
      const rows = await events();
      expect(rows).toHaveLength(3);
      const byPage = Object.fromEntries(rows.map((r) => [r.pageType, r.visitorDayHash]));
      expect(byPage.home).toBe(byPage.contact);
      expect(byPage.about).not.toBe(byPage.home);
      // Sal diaria: pasada la medianoche UTC el mismo visitante es otro hash.
      w.h.clock.set("2026-11-12T00:00:05Z");
      await w.postEvents([pageView()]);
      const next = (await events()).find((r) => r.day === "2026-11-12")!;
      expect(next.visitorDayHash).not.toBe(byPage.home);
    });

    it("la sal diaria es aleatoria y vive en DailySalt: una por dia, 64 hex; al estrenar un dia se descartan las anteriores (D3: a las 24 h)", async () => {
      const { migrator } = w.h;
      // Sales viejas (muy anteriores a cualquier fecha del reloj y de la base): D3 descarta la sal a las 24 h.
      await migrator.query(
        `INSERT INTO "DailySalt" ("day","salt") VALUES ('2020-01-01', $1), ('2020-01-02', $2)
         ON CONFLICT ("day") DO NOTHING`,
        ["1".repeat(64), "2".repeat(64)],
      );
      w.h.clock.set("2026-11-13T09:00:00Z");
      await w.postEvents([pageView()]);
      const salts = async () =>
        (
          await migrator.query<{ day: string; salt: string }>(
            `SELECT "day"::text AS day, "salt" FROM "DailySalt" WHERE "day" >= '2020-01-01' AND "day" <= '2026-11-13' ORDER BY 1`,
          )
        ).rows;
      // La limpieza es de mejor esfuerzo y corre despues de responder: se espera a que termine.
      const deadline = Date.now() + 5_000;
      while ((await salts()).some((r) => r.day === "2020-01-01") && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const rows = await salts();
      // Queda SOLO la sal de hoy: ni ayer ni antes.
      expect(rows.map((r) => r.day)).toEqual(["2026-11-13"]);
      expect(rows.find((r) => r.day === "2026-11-13")!.salt).toMatch(/^[0-9a-f]{64}$/);
      // La sal del dia se reutiliza: otro pedido del mismo dia no la cambia.
      const before = rows.find((r) => r.day === "2026-11-13")!.salt;
      await w.postEvents([pageView({ pageType: "contact" })]);
      expect((await salts()).find((r) => r.day === "2026-11-13")!.salt).toBe(before);
    });

    it("el corte del dia crudo es UTC: 23:59:59 y 00:00:01 caen en particiones distintas", async () => {
      w.h.clock.set("2026-11-11T23:59:59Z");
      await w.postEvents([pageView()]);
      w.h.clock.set("2026-11-12T00:00:01Z");
      await w.postEvents([pageView({ pageType: "contact" })]);
      const rows = await events();
      expect(rows.map((r) => [r.day, r.part])).toEqual([
        ["2026-11-11", "MetricEvent_20261111"],
        ["2026-11-12", "MetricEvent_20261112"],
      ]);
    });

    it("un referrer del propio dominio del tenant no es un origen (entrada directa); el de otro dominio si", async () => {
      const { migrator } = w.h;
      await migrator.query("BEGIN");
      try {
        await migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
        await migrator.query(`UPDATE "Tenant" SET "domain" = $1 WHERE "id" = $2`, [
          "www.inmo-a.example",
          w.tenantId.a,
        ]);
        await migrator.query("COMMIT");
      } catch (error) {
        await migrator.query("ROLLBACK");
        throw error;
      }
      await w.postEvents([pageView({ signals: { referrerHost: "inmo-a.example" } })]);
      await w.postEvents([
        pageView({ pageType: "contact", signals: { referrerHost: "bing.com" } }),
      ]);
      const rows = await events();
      expect(rows.find((r) => r.pageType === "home")).toMatchObject({
        channel: "direct",
        platform: null,
      });
      expect(rows.find((r) => r.pageType === "contact")).toMatchObject({
        channel: "organic_search",
        platform: "bing",
      });
    });

    it("un evento de la entrada guarda canal/plataforma/campania; los demas no", async () => {
      await w.postEvents([
        pageView({ signals: { utm: { source: "chatgpt.com" } } }),
        { type: "whatsapp_click", pageType: "home", locale: "es" },
      ]);
      const rows = await events();
      const entry = rows.find((r) => r.eventType === "page_view")!;
      const click = rows.find((r) => r.eventType === "whatsapp_click")!;
      expect(entry).toMatchObject({ channel: "ai_assistant", platform: "chatgpt" });
      expect(click).toMatchObject({ channel: null, platform: null, campaign: null });
    });
  });

  describe("MET-01..03", () => {
    it("MET-01: un user-agent de bot conocido no genera eventos y se cuenta en MetricRejection (capa 3)", async () => {
      const res = await w.postEvents([pageView(), pageView({ pageType: "listing" })], {
        userAgent: BOT_UA,
      });
      expect(res.status).toBe(204);
      expect(await events()).toHaveLength(0);
      expect(await rejections()).toEqual([
        { reason: "bot_user_agent", layer: 3, count: 2, day: "2026-11-11" },
      ]);
    });

    it("MET-02: recargar la pagina 5 veces en 10 segundos cuenta una sola vista", async () => {
      for (let i = 0; i < 5; i++) {
        expect((await w.postEvents([pageView()])).status).toBe(204);
        w.h.clock.advance(2_000); // 5 recargas en 8 s
      }
      expect(await events()).toHaveLength(1);
      expect(await rejectionMap()).toEqual({ duplicate: 4 });
      // Pasada la ventana, una vista nueva SI cuenta.
      w.h.clock.advance(3_000);
      await w.postEvents([pageView()]);
      expect(await events()).toHaveLength(2);
    });

    it("MET-03: un link de 'Bio de Instagram' se clasifica organic_social / instagram", async () => {
      const bio = UTM_PLACEMENT_PARAMS.instagram_bio;
      await w.postEvents([
        pageView({
          signals: { utm: { source: bio.source, medium: bio.medium, content: bio.content } },
        }),
      ]);
      expect((await events())[0]).toMatchObject({
        channel: "organic_social",
        platform: "instagram",
      });
    });
  });

  describe("capas anti-bots y rechazos", () => {
    it("capa 6: un referrer de spam se descarta y se cuenta; el evento limpio del mismo lote pasa", async () => {
      await w.postEvents([
        pageView({ signals: { referrerHost: "semalt.com" } }),
        pageView({ pageType: "listing", signals: { referrerHost: "google.com" } }),
      ]);
      const rows = await events();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ pageType: "listing", channel: "organic_search" });
      expect(await rejections()).toEqual([
        { reason: "spam_referrer", layer: 6, count: 1, day: "2026-11-11" },
      ]);
    });

    it("capa 4: pasado el tope por minuto el visitante se descarta (y vuelve a entrar al pasar el minuto)", async () => {
      const distinct = () =>
        Array.from({ length: 20 }, () => ({
          type: "property_view",
          pageType: "property_detail",
          listingId: randomUUID(),
          locale: "es",
        }));
      for (let i = 0; i < 3; i++) await w.postEvents(distinct()); // 60 aceptados = el tope
      expect(await events()).toHaveLength(60);
      await w.postEvents(distinct());
      expect(await events()).toHaveLength(60);
      expect(await rejections()).toEqual([
        { reason: "visitor_rate_exceeded", layer: 4, count: 20, day: "2026-11-11" },
      ]);
      // Otro visitante no se ve afectado.
      await w.postEvents([pageView()], { clientIp: "198.51.100.5" });
      expect(await events()).toHaveLength(61);
      // Pasado el minuto, el visitante vuelve a contar.
      w.h.clock.advance(61_000);
      await w.postEvents([pageView({ pageType: "about" })]);
      expect(await events()).toHaveLength(62);
    });

    it("capa 4 con lotes CONCURRENTES: el tope de 60 vale aunque lleguen a la vez (BUG-M6-06-1), sin tocar a otros visitantes ni tenants", async () => {
      const distinct = () =>
        Array.from({ length: 20 }, () => ({
          type: "property_view",
          pageType: "property_detail",
          listingId: randomUUID(),
          locale: "es",
        }));
      const responses = await Promise.all([
        ...Array.from({ length: 4 }, () => w.postEvents(distinct())),
        w.postEvents(distinct(), { clientIp: "198.51.100.5" }),
        w.postEvents(distinct(), { tenant: "b" }),
      ]);
      // 204 siempre, sin importar si el evento se guardo o no.
      expect(responses.map((r) => r.status)).toEqual([204, 204, 204, 204, 204, 204]);
      const byVisitor = new Map<string, number>();
      for (const row of await events()) {
        byVisitor.set(row.visitorDayHash, (byVisitor.get(row.visitorDayHash) ?? 0) + 1);
      }
      // Visitante de la IP de prueba: exactamente el tope (3 lotes enteros; el cuarto se descarta completo).
      expect([...byVisitor.values()].sort((x, y) => x - y)).toEqual([20, 60]);
      expect(await rejections()).toEqual([
        { reason: "visitor_rate_exceeded", layer: 4, count: 20, day: "2026-11-11" },
      ]);
      // El tenant B tiene su propio visitante (el hash es por tenant): 20 guardados, ningun rechazo.
      expect(await events("b")).toHaveLength(20);
      expect(await rejections("b")).toEqual([]);
    });

    it("Zod: un cuerpo que no es un lote valido se cuenta como invalid_payload y responde 204", async () => {
      for (const body of [{ events: "x" }, {}, { events: [], context: { userAgent: HUMAN_UA } }]) {
        expect((await w.post(EVENTS, body)).status).toBe(204);
      }
      expect(await events()).toHaveLength(0);
      expect(await rejections()).toEqual([
        { reason: "invalid_payload", layer: null, count: 3, day: "2026-11-11" },
      ]);
    });

    it("Zod: los eventos malos se descartan de a uno; un campo con IP no entra", async () => {
      await w.postEvents([
        pageView(),
        { type: "inventado", pageType: "home", locale: "es" },
        { ...pageView({ pageType: "contact" }), ip: VISITOR_IP },
      ]);
      expect(await events()).toHaveLength(1);
      expect(await rejectionMap()).toEqual({ invalid_payload: 2 });
    });

    it("los rechazos del mismo dia y motivo se acumulan en una sola fila; otro dia, otra fila", async () => {
      await w.postEvents([pageView()], { userAgent: BOT_UA });
      await w.postEvents([pageView()], { userAgent: BOT_UA });
      w.h.clock.set("2026-11-12T10:00:00Z");
      await w.postEvents([pageView()], { userAgent: BOT_UA });
      expect(await rejections()).toEqual([
        { reason: "bot_user_agent", layer: 3, count: 2, day: "2026-11-11" },
        { reason: "bot_user_agent", layer: 3, count: 1, day: "2026-11-12" },
      ]);
    });

    it("la capa que registra cada rechazo es la de shared (una sola fuente)", async () => {
      await w.postEvents([pageView()], { userAgent: BOT_UA });
      await w.postEvents([pageView({ signals: { referrerHost: "semalt.com" } })]);
      for (const row of await rejections()) {
        expect(row.layer).toBe(
          METRIC_REJECTION_LAYER[row.reason as keyof typeof METRIC_REJECTION_LAYER],
        );
      }
    });
  });

  describe("firma, tenant e IP del visitante", () => {
    it("sin firma, con clave inventada o con la firma de A declarando B -> 401 y nada se guarda", async () => {
      const body = { events: [pageView()], context: { userAgent: HUMAN_UA } };
      expect((await w.post(EVENTS, body, { signWith: "none" })).status).toBe(401);
      expect((await w.post(EVENTS, body, { tenant: "a", declare: w.tenantId.b })).status).toBe(401);
      expect((await w.post(EVENTS, body, { tenant: "b", declare: w.tenantId.a })).status).toBe(401);
      expect(await events("a")).toHaveLength(0);
      expect(await events("b")).toHaveLength(0);
    });

    it("el tenant sale solo de la firma: el cuerpo con otro tenantId se rechaza y B no recibe nada", async () => {
      await w.post(EVENTS, {
        events: [pageView()],
        context: { userAgent: HUMAN_UA },
        tenantId: w.tenantId.b,
      });
      expect(await events("b")).toHaveLength(0);
      expect(await rejections("b")).toEqual([]);
      expect(await rejectionMap("a")).toEqual({ invalid_payload: 1 });
      // Con la firma de B los eventos son de B y A no cambia.
      await w.postEvents([pageView()], { tenant: "b" });
      expect(await events("b")).toHaveLength(1);
      expect(await events("a")).toHaveLength(0);
    });

    it("sin la IP del visitante -> 422 (el sitio armo mal el pedido); con una IP invalida la firma la rechaza (401); nada se guarda", async () => {
      const missing = await w.postEvents([pageView()], { clientIp: null });
      expect(missing.status).toBe(422);
      expect(ApiErrorResponseSchema.safeParse(missing.body).success).toBe(true);
      for (const clientIp of ["no-es-ip", "1.1.1.1, 2.2.2.2"]) {
        const res = await w.postEvents([pageView()], { clientIp });
        expect(res.status, String(clientIp)).toBe(401);
      }
      expect(await events()).toHaveLength(0);
      expect(await rejections()).toEqual([]);
    });

    it("una IP agregada despues de firmar invalida la firma (401)", async () => {
      // Firmado sin IP, enviado con una: lo arma el propio `post` con clientIp null y un header extra.
      const body = { events: [pageView()], context: { userAgent: HUMAN_UA } };
      const res = await w.post(EVENTS, body, { clientIp: null }).set("x-sp-client-ip", VISITOR_IP);
      expect(res.status).toBe(401);
    });

    it("sin particion para el dia el pedido falla (5xx) y no deja datos a medias", async () => {
      w.h.clock.set("2027-03-01T12:00:00Z");
      const res = await w.postEvents([pageView(), pageView({ pageType: "contact" })]);
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(await events()).toHaveLength(0);
      expect(await rejections()).toEqual([]);
    });
  });

  describe("busquedas", () => {
    const search = (extra: Record<string, unknown> = {}) => ({
      locale: "es",
      operation: "sale",
      propertyType: "casa",
      locality: "parana",
      currency: "USD",
      priceMin: 5_000_000,
      priceMax: 9_000_000,
      bedrooms: 2,
      resultCount: 0,
      ...extra,
    });
    const run = (body: unknown, opts: { userAgent?: string; tenant?: TenantKey } = {}) =>
      w.post(SEARCHES, body, { userAgent: HUMAN_UA, ...opts });
    const searchRows = async (tenant: TenantKey = "a") =>
      (
        await w.h.migrator.query<Record<string, unknown>>(
          `SELECT "locale","operation","propertyType","locality","neighborhood","currency",
                  "priceMin"::int AS "priceMin","priceMax"::int AS "priceMax","rooms","bedrooms","resultCount",
                  "visitorDayHash","day"::text AS "day"
           FROM "SearchEvent" WHERE "tenantId" = $1`,
          [w.tenantId[tenant]],
        )
      ).rows;

    it("204 y queda el evento de busqueda con sus filtros, mas un evento `search` del mismo visitante", async () => {
      expect(PublicSearchEventSchema.safeParse(search()).success).toBe(true);
      const res = await run(search());
      expect(res.status).toBe(204);
      const rows = await searchRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        operation: "sale",
        propertyType: "casa",
        locality: "parana",
        currency: "USD",
        priceMin: 5_000_000,
        priceMax: 9_000_000,
        bedrooms: 2,
        resultCount: 0,
        day: "2026-11-11",
      });
      const metric = (await events()).find((e) => e.eventType === "search")!;
      expect(metric).toMatchObject({ pageType: "listing", device: "mobile" });
      expect(metric.visitorDayHash).toBe(rows[0]!.visitorDayHash);
    });

    it("la misma busqueda repetida en 10 s cuenta una vez; con otros filtros, otra", async () => {
      await run(search());
      await run(search());
      await run(search({ bedrooms: 3 }));
      expect(await searchRows()).toHaveLength(2);
      expect(await rejectionMap()).toEqual({ duplicate: 1 });
    });

    it("un bot no genera busquedas (MET-01 para busquedas) y un cuerpo invalido se cuenta", async () => {
      await run(search(), { userAgent: BOT_UA });
      await run({ texto: "libre" });
      expect(await searchRows()).toHaveLength(0);
      expect(await rejectionMap()).toEqual({ bot_user_agent: 1, invalid_payload: 1 });
    });

    it("sin el user-agent firmado -> 422; con la firma de B las busquedas son de B", async () => {
      const res = await w.post(SEARCHES, search(), {});
      expect(res.status).toBe(422);
      await run(search(), { tenant: "b" });
      expect(await searchRows("a")).toHaveLength(0);
      expect(await searchRows("b")).toHaveLength(1);
    });
  });

  describe("privacidad: la IP y el user-agent no se guardan ni se loguean", () => {
    it("tras ingestar eventos, rechazos y busquedas, ninguna tabla ni el log contiene la IP ni el user-agent", async () => {
      await w.postEvents([pageView(), pageView({ signals: { utm: { source: "instagram" } } })]);
      await w.postEvents([pageView({ pageType: "contact" })], { userAgent: BOT_UA });
      await w.postEvents([pageView({ signals: { referrerHost: "semalt.com" } })]);
      await w.post(SEARCHES, { locale: "es", resultCount: 3 }, { userAgent: HUMAN_UA });
      await w.postEvents([pageView()], { clientIp: "no-es-ip" }); // 401
      expect(await events()).not.toHaveLength(0);

      const { rows: tables } = await w.h.migrator.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
      );
      for (const { table_name: table } of tables) {
        for (const needle of [VISITOR_IP, "no-es-ip", "iPhone", "Googlebot", "Mozilla"]) {
          const { rows } = await w.h.migrator.query<{ n: string }>(
            `SELECT count(*) AS n FROM "${table}" x WHERE to_jsonb(x)::text LIKE $1`,
            [`%${needle}%`],
          );
          expect(Number(rows[0]!.n), `${table} contiene ${needle}`).toBe(0);
        }
      }
      const log = w.logs.join("\n");
      expect(log.length).toBeGreaterThan(0);
      for (const needle of [VISITOR_IP, "no-es-ip", "iPhone", "Googlebot", "Mozilla"]) {
        expect(log, `el log contiene ${needle}`).not.toContain(needle);
      }
    });

    it("MetricEvent no tiene ninguna columna de IP, user-agent ni URL", async () => {
      const { rows } = await w.h.migrator.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name IN ('MetricEvent','SearchEvent','MetricRejection')`,
      );
      for (const { column_name } of rows) {
        expect(column_name.toLowerCase()).not.toMatch(/(^|_)ip($|_)|useragent|url|referrer|cookie/);
      }
    });
  });
});
