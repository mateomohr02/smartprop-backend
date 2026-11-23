import { UTM_PLACEMENT_PARAMS, type BeaconEvent } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import type {
  MetricEventInsert,
  MetricIngestRepository,
  RecentVisitorEvent,
  RejectionCounts,
  SearchEventInsert,
} from "../../db/repositories/metric-ingest.repository.js";
import { FakeClock } from "../../shared/clock/index.js";
import { DEFAULT_METRICS_CONFIG } from "./metrics.config.js";
import {
  createMetricsIngestService,
  sanitizeSignals,
  searchFiltersKey,
} from "./metrics.ingest.service.js";
import type { DailySaltProvider } from "./metrics.visitor.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const LISTING = "33333333-3333-4333-8333-333333333333";
const IP = "203.0.113.77";
const HUMAN_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const BOT_UA = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const NOW = "2026-11-14T15:30:00.000Z";

interface FakeRepoOptions {
  recent?: RecentVisitorEvent[];
  searchKeys?: string[];
  ownHosts?: string[];
  /** Publicaciones `published` del tenant de la firma (D34): las unicas que cuentan apariciones. */
  published?: string[];
  timezone?: string;
}

function fakeRepo(options: FakeRepoOptions = {}) {
  const events: MetricEventInsert[] = [];
  const searches: SearchEventInsert[] = [];
  const rejections: RejectionCounts[] = [];
  const impressions: Array<{ day: string; counts: Map<string, number> }> = [];
  const calls: string[] = [];
  const repository: MetricIngestRepository = {
    lockVisitor: () => {
      calls.push("lock");
      return Promise.resolve();
    },
    recentVisitorEvents: () => {
      calls.push("recent");
      return Promise.resolve(options.recent ?? []);
    },
    recentSearchKeys: () => {
      calls.push("recentSearch");
      return Promise.resolve(options.searchKeys ?? []);
    },
    insertEvents: (rows) => {
      events.push(...rows);
      return Promise.resolve();
    },
    insertSearch: (row) => {
      searches.push(row);
      return Promise.resolve();
    },
    recordRejections: (_tenant, _day, counts) => {
      rejections.push(counts);
      return Promise.resolve();
    },
    ownHosts: () => {
      calls.push("ownHosts");
      return Promise.resolve(options.ownHosts ?? []);
    },
    tenantTimezone: () => Promise.resolve(options.timezone ?? "America/Argentina/Cordoba"),
    publishedListingIds: (_tenant, ids) =>
      Promise.resolve(ids.filter((id) => (options.published ?? []).includes(id))),
    addImpressions: (_tenant, day, counts) => {
      impressions.push({ day, counts: new Map(counts) });
      return Promise.resolve();
    },
  };
  return { repository, events, searches, rejections, impressions, calls };
}

const fixedSalts: DailySaltProvider = {
  saltFor: (day) => Promise.resolve(day.replaceAll("-", "").padEnd(64, "0")),
};

function setup(options: FakeRepoOptions = {}, config = DEFAULT_METRICS_CONFIG) {
  const fake = fakeRepo(options);
  const clock = new FakeClock(NOW);
  const service = createMetricsIngestService({
    repository: fake.repository,
    clock,
    salts: fixedSalts,
    config,
  });
  return { ...fake, clock, service };
}

const pageView = (extra: Partial<BeaconEvent> = {}): BeaconEvent => ({
  type: "page_view",
  pageType: "home",
  locale: "es",
  ...extra,
});

const batch = (events: unknown[], context: Record<string, unknown> = {}) => ({
  events,
  context: { userAgent: HUMAN_UA, country: "AR", region: "S", ...context },
});

const ingest = (s: ReturnType<typeof setup>, body: unknown, tenantId = TENANT, clientIp = IP) =>
  s.service.ingestEvents({ tenantId, clientIp, body });

const rejectedTotal = (s: ReturnType<typeof setup>): RejectionCounts =>
  s.rejections.reduce<RejectionCounts>((acc, counts) => {
    for (const [reason, n] of Object.entries(counts))
      acc[reason as keyof RejectionCounts] = (acc[reason as keyof RejectionCounts] ?? 0) + n;
    return acc;
  }, {});

describe("ingesta de eventos (L05) · atomicidad por visitante", () => {
  it("toma el candado del visitante ANTES de leer la frecuencia (lote y busqueda)", async () => {
    const s = setup();
    await ingest(s, batch([pageView()]));
    expect(s.calls.indexOf("lock")).toBeGreaterThanOrEqual(0);
    expect(s.calls.indexOf("lock")).toBeLessThan(s.calls.indexOf("recent"));
    const t = setup();
    await t.service.ingestSearch({
      tenantId: TENANT,
      clientIp: IP,
      userAgent: HUMAN_UA,
      body: { locale: "es", resultCount: 3 },
    });
    expect(t.calls.indexOf("lock")).toBeLessThan(t.calls.indexOf("recent"));
  });

  it("un lote descartado antes del hash (bot) no toma candado", async () => {
    const s = setup();
    await ingest(s, batch([pageView()], { userAgent: "Googlebot/2.1" }));
    expect(s.calls).toEqual([]);
  });
});

describe("ingesta de eventos (L05) · camino feliz", () => {
  it("guarda el evento con el dia UTC, dispositivo, pais/region y hash diario (nunca IP ni user-agent)", async () => {
    const s = setup();
    const out = await ingest(s, batch([pageView()]));
    expect(out).toEqual({ accepted: 1, rejected: {} });
    expect(s.events).toHaveLength(1);
    const row = s.events[0]!;
    expect(row).toMatchObject({
      tenantId: TENANT,
      day: "2026-11-14",
      eventType: "page_view",
      pageType: "home",
      device: "mobile",
      locale: "es",
      country: "AR",
      region: "S",
      channel: null,
      platform: null,
      campaign: null,
    });
    expect(row.occurredAt.toISOString()).toBe(NOW);
    expect(row.visitorDayHash).toMatch(/^[0-9a-f]{64}$/);
    const everything = JSON.stringify([s.events, s.rejections, s.searches]);
    expect(everything).not.toContain(IP);
    expect(everything).not.toContain("iPhone");
    expect(everything).not.toContain("Mozilla");
  });

  it("el dia del evento es el dia UTC, no el local: 23:30 en Cordoba (UTC-3) ya es el dia siguiente en UTC", async () => {
    const s = setup();
    s.clock.set("2026-11-14T02:30:00.000Z"); // 23:30 del 13 en Cordoba
    await ingest(s, batch([pageView()]));
    expect(s.events[0]!.day).toBe("2026-11-14");
    s.clock.set("2026-11-14T23:59:59.000Z");
    const s2 = setup();
    s2.clock.set("2026-11-14T23:59:59.000Z");
    await ingest(s2, batch([pageView()]));
    expect(s2.events[0]!.day).toBe("2026-11-14");
  });

  it("MET-03: el link de 'Bio de Instagram' se clasifica organic_social / instagram (solo en la entrada)", async () => {
    const s = setup();
    const placement = UTM_PLACEMENT_PARAMS.instagram_bio;
    await ingest(
      s,
      batch([
        pageView({
          signals: {
            utm: {
              source: placement.source,
              medium: placement.medium,
              content: placement.content,
              campaign: "Verano",
            },
          },
        }),
        { type: "whatsapp_click", pageType: "home", locale: "es" },
      ]),
    );
    expect(s.events).toHaveLength(2);
    expect(s.events[0]).toMatchObject({
      channel: "organic_social",
      platform: "instagram",
      campaign: "verano",
    });
    // El evento que no trae `signals` no es la entrada: sin canal.
    expect(s.events[1]).toMatchObject({ channel: null, platform: null, campaign: null });
  });

  it("MET-04: utm de chatgpt y referrer de perplexity son ai_assistant", async () => {
    const s = setup();
    await ingest(s, batch([pageView({ signals: { utm: { source: "chatgpt.com" } } })]));
    expect(s.events[0]).toMatchObject({ channel: "ai_assistant", platform: "chatgpt" });
    const s2 = setup();
    await ingest(s2, batch([pageView({ signals: { referrerHost: "perplexity.ai" } })]));
    expect(s2.events[0]).toMatchObject({ channel: "ai_assistant", platform: "perplexity" });
  });

  it("una entrada con signals vacias es trafico directo; un referrer propio no es un origen", async () => {
    const s = setup({ ownHosts: ["www.inmo-a.example"] });
    await ingest(
      s,
      batch([
        pageView({ signals: {} }),
        pageView({ pageType: "listing", signals: { referrerHost: "inmo-a.example" } }),
      ]),
    );
    expect(s.events[0]).toMatchObject({ channel: "direct", platform: null });
    expect(s.events[1]).toMatchObject({ channel: "direct" });
    expect(s.calls).toContain("ownHosts");
  });

  it("no consulta el dominio del tenant si ningun evento trae referrer", async () => {
    const s = setup();
    await ingest(s, batch([pageView({ signals: { utm: { source: "instagram" } } })]));
    expect(s.calls).not.toContain("ownHosts");
  });

  it("section_view y los eventos de publicacion llevan su entidad", async () => {
    const s = setup();
    await ingest(
      s,
      batch([
        { type: "section_view", pageType: "home", section: "hero", locale: "pt" },
        { type: "property_view", pageType: "property_detail", listingId: LISTING, locale: "es" },
      ]),
    );
    expect(s.events[0]).toMatchObject({ eventType: "section_view", section: "hero", locale: "pt" });
    expect(s.events[1]).toMatchObject({ eventType: "property_view", listingId: LISTING });
  });

  it("el tenant lo fija el llamador (la firma): ni un tenantId ni un campo extra en el cuerpo se usan", async () => {
    const s = setup();
    const out = await ingest(s, {
      ...batch([pageView()]),
      tenantId: "22222222-2222-4222-8222-222222222222",
    });
    // Un campo no declarado invalida el sobre (schema estricto): nada se guarda y se cuenta el rechazo.
    expect(out.accepted).toBe(0);
    expect(s.events).toHaveLength(0);
    expect(rejectedTotal(s)).toEqual({ invalid_payload: 1 });
    const ok = setup();
    await ingest(ok, batch([pageView()]));
    expect(ok.events[0]!.tenantId).toBe(TENANT);
  });
});

describe("ingesta de eventos · rechazos y sus capas", () => {
  it("Zod: un sobre invalido (sin eventos, mas de 20, sin context, user-agent vacio) cuenta un invalid_payload", async () => {
    for (const body of [
      { events: [], context: { userAgent: HUMAN_UA } },
      { events: Array.from({ length: 21 }, () => pageView()), context: { userAgent: HUMAN_UA } },
      { events: [pageView()] },
      { events: [pageView()], context: { userAgent: "" } },
      null,
      "texto",
    ]) {
      const s = setup();
      const out = await ingest(s, body);
      expect(out, JSON.stringify(body)?.slice(0, 40)).toEqual({
        accepted: 0,
        rejected: { invalid_payload: 1 },
      });
      expect(s.events).toHaveLength(0);
      expect(s.calls).toEqual([]); // ni siquiera calculo el hash ni consulto la base
    }
  });

  it("Zod: los eventos malos se descartan uno por uno y los buenos pasan", async () => {
    const s = setup();
    const out = await ingest(
      s,
      batch([
        pageView(),
        { type: "inventado", pageType: "home", locale: "es" },
        { type: "property_view", pageType: "property_detail", locale: "es" }, // falta listingId
        { type: "page_view", pageType: "home", locale: "es", ip: "1.2.3.4" }, // campo extra
      ]),
    );
    expect(out.accepted).toBe(1);
    expect(out.rejected).toEqual({ invalid_payload: 3 });
  });

  it("capa 3 (MET-01): un user-agent de bot no genera eventos y se cuenta bot_user_agent por evento", async () => {
    const s = setup();
    const out = await ingest(
      s,
      batch([pageView(), pageView({ pageType: "listing" })], { userAgent: BOT_UA }),
    );
    expect(out).toEqual({ accepted: 0, rejected: { bot_user_agent: 2 } });
    expect(s.events).toHaveLength(0);
    expect(s.calls).toEqual([]); // se corta antes del hash y de la base
  });

  it.each([
    "Mozilla/5.0 (Windows NT 10.0) HeadlessChrome/120.0 Safari/537.36",
    "curl/8.4.0",
    "python-requests/2.31.0",
    "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
  ])("capa 3: %s es un bot", async (userAgent) => {
    const s = setup();
    const out = await ingest(s, batch([pageView()], { userAgent }));
    expect(out.rejected).toEqual({ bot_user_agent: 1 });
  });

  it("capa 6: un referrer de spam descarta solo ese evento y se cuenta spam_referrer", async () => {
    const s = setup();
    const out = await ingest(
      s,
      batch([
        pageView({ signals: { referrerHost: "semalt.com" } }),
        pageView({ pageType: "listing", signals: { referrerHost: "google.com" } }),
      ]),
    );
    expect(out).toEqual({ accepted: 1, rejected: { spam_referrer: 1 } });
    expect(s.events).toHaveLength(1);
    expect(s.events[0]!.pageType).toBe("listing");
  });

  it("capa 4: con N eventos en el ultimo minuto, el siguiente se descarta (visitor_rate_exceeded)", async () => {
    const recent: RecentVisitorEvent[] = Array.from({ length: 60 }, (_, i) => ({
      eventType: "section_view",
      pageType: "home",
      section: "hero",
      listingId: null,
      postId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      occurredAt: new Date("2026-11-14T15:29:30.000Z"),
    }));
    const s = setup({ recent });
    const out = await ingest(s, batch([pageView(), pageView({ pageType: "listing" })]));
    expect(out).toEqual({ accepted: 0, rejected: { visitor_rate_exceeded: 2 } });
  });

  it("capa 4: el tope cuenta tambien los eventos aceptados del propio lote", async () => {
    const s = setup({}, { ...DEFAULT_METRICS_CONFIG, visitorMaxEventsPerMinute: 2 });
    const out = await ingest(
      s,
      batch([
        pageView(),
        pageView({ pageType: "listing" }),
        pageView({ pageType: "contact" }),
        pageView({ pageType: "about" }),
      ]),
    );
    expect(out).toEqual({ accepted: 2, rejected: { visitor_rate_exceeded: 2 } });
  });

  it("MET-02: recargar la misma pagina dentro de 10 s cuenta una sola vista (duplicate)", async () => {
    const recent: RecentVisitorEvent[] = [
      {
        eventType: "page_view",
        pageType: "home",
        section: null,
        listingId: null,
        postId: null,
        occurredAt: new Date("2026-11-14T15:29:55.000Z"), // hace 5 s
      },
    ];
    const s = setup({ recent });
    const out = await ingest(s, batch([pageView()]));
    expect(out).toEqual({ accepted: 0, rejected: { duplicate: 1 } });
  });

  it("MET-02: cinco recargas en el mismo lote cuentan una vista", async () => {
    const s = setup();
    const out = await ingest(s, batch(Array.from({ length: 5 }, () => pageView())));
    expect(out).toEqual({ accepted: 1, rejected: { duplicate: 4 } });
  });

  it("una vista anterior a la ventana (> 10 s) no es duplicado, y otra entidad tampoco", async () => {
    const recent: RecentVisitorEvent[] = [
      {
        eventType: "page_view",
        pageType: "home",
        section: null,
        listingId: null,
        postId: null,
        occurredAt: new Date("2026-11-14T15:29:40.000Z"), // hace 20 s
      },
    ];
    const s = setup({ recent });
    const out = await ingest(
      s,
      batch([
        pageView(),
        { type: "property_view", pageType: "property_detail", listingId: LISTING, locale: "es" },
        {
          type: "property_view",
          pageType: "property_detail",
          listingId: "44444444-4444-4444-8444-444444444444",
          locale: "es",
        },
      ]),
    );
    expect(out).toEqual({ accepted: 3, rejected: {} });
  });

  it("cada rechazo queda registrado una sola vez por llamada, con todos los motivos del lote", async () => {
    const s = setup();
    await ingest(
      s,
      batch([
        pageView({ signals: { referrerHost: "semalt.com" } }),
        pageView(),
        pageView(),
        { type: "x" },
      ]),
    );
    expect(s.rejections).toEqual([{ invalid_payload: 1, spam_referrer: 1, duplicate: 1 }]);
  });
});

describe("ingesta de busquedas", () => {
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
  const run = (s: ReturnType<typeof setup>, body: unknown, userAgent = HUMAN_UA) =>
    s.service.ingestSearch({ tenantId: TENANT, clientIp: IP, userAgent, body });

  it("guarda el evento de busqueda con sus filtros y un evento `search` (sin IP ni user-agent)", async () => {
    const s = setup();
    const out = await run(s, search());
    expect(out).toEqual({ accepted: 1, rejected: {} });
    expect(s.events).toHaveLength(1);
    expect(s.events[0]).toMatchObject({
      eventType: "search",
      pageType: "listing",
      device: "mobile",
      channel: null,
    });
    expect(s.searches[0]).toMatchObject({
      tenantId: TENANT,
      day: "2026-11-14",
      operation: "sale",
      propertyType: "casa",
      locality: "parana",
      neighborhood: null,
      currency: "USD",
      priceMin: 5_000_000,
      priceMax: 9_000_000,
      rooms: null,
      bedrooms: 2,
      resultCount: 0,
    });
    expect(s.searches[0]!.visitorDayHash).toBe(s.events[0]!.visitorDayHash);
    const everything = JSON.stringify([s.events, s.searches]);
    expect(everything).not.toContain(IP);
    expect(everything).not.toContain("Mozilla");
  });

  it("Zod: un cuerpo invalido (filtro inventado, barrio sin localidad) cuenta invalid_payload", async () => {
    for (const body of [
      search({ texto: "libre" }),
      search({ locality: undefined, neighborhood: "centro" }),
      {},
    ]) {
      const s = setup();
      expect(await run(s, body)).toEqual({ accepted: 0, rejected: { invalid_payload: 1 } });
      expect(s.searches).toHaveLength(0);
    }
  });

  it("capa 3: un bot no genera busquedas", async () => {
    const s = setup();
    expect(await run(s, search(), BOT_UA)).toEqual({
      accepted: 0,
      rejected: { bot_user_agent: 1 },
    });
    expect(s.searches).toHaveLength(0);
  });

  it("capa 4: el visitante que ya llego al tope por minuto no suma busquedas", async () => {
    const recent = Array.from({ length: 60 }, () => ({
      eventType: "page_view" as const,
      pageType: "home" as const,
      section: null,
      listingId: null,
      postId: null,
      occurredAt: new Date("2026-11-14T15:29:30.000Z"),
    }));
    const s = setup({ recent });
    expect(await run(s, search())).toEqual({ accepted: 0, rejected: { visitor_rate_exceeded: 1 } });
  });

  it("deduplica la misma busqueda repetida en pocos segundos, pero no una con otros filtros", async () => {
    const key = searchFiltersKey(search() as never);
    const s = setup({ searchKeys: [key] });
    expect(await run(s, search())).toEqual({ accepted: 0, rejected: { duplicate: 1 } });
    const other = setup({ searchKeys: [key] });
    expect(await run(other, search({ bedrooms: 3 }))).toEqual({ accepted: 1, rejected: {} });
  });

  it("la clave de filtros ignora la cantidad de resultados y el orden de las claves", () => {
    const a = searchFiltersKey({ locale: "es", operation: "sale", resultCount: 3 });
    const b = searchFiltersKey({ resultCount: 99, operation: "sale", locale: "es" });
    expect(a).toBe(b);
    expect(a).not.toBe(searchFiltersKey({ locale: "pt", operation: "sale", resultCount: 3 }));
  });
});

describe("texto libre del navegador (utm y slugs)", () => {
  it("un utm con caracteres fuera de [A-Za-z0-9_.~ -] se ignora (el evento no se descarta)", async () => {
    const s = setup();
    await ingest(
      s,
      batch([
        pageView({
          signals: {
            utm: { source: "instagram", medium: "social", campaign: "<script>alert(1)</script>" },
          },
        }),
        pageView({
          pageType: "listing",
          signals: { utm: { source: "instagram", campaign: "Verano 2026 - promo" } },
        }),
      ]),
    );
    expect(s.events).toHaveLength(2);
    // Sin la campania insegura el canal se sigue clasificando por el resto de los utm.
    expect(s.events[0]).toMatchObject({
      channel: "organic_social",
      platform: "instagram",
      campaign: null,
    });
    expect(s.events[1]).toMatchObject({ campaign: "verano 2026 - promo" });
  });

  it("cualquier campania guardada cumple la regex que la base exige", async () => {
    const s = setup();
    for (const campaign of ["a b", "x_y.z~w-1", "ñandú", "a".repeat(101), "a'b", "a;b", "<b>"]) {
      await ingest(
        s,
        batch([pageView({ pageType: "about", signals: { utm: { source: "x", campaign } } })]),
      );
      s.clock.advance(11_000);
    }
    expect(s.events.length).toBeGreaterThan(0);
    for (const row of s.events) {
      expect(row.campaign === null || /^[A-Za-z0-9_.~ -]{1,100}$/.test(row.campaign)).toBe(true);
    }
  });

  it("sanitizeSignals no toca senales sin utm y deja pasar los utm inocuos", () => {
    expect(sanitizeSignals({ referrerHost: "google.com" })).toEqual({ referrerHost: "google.com" });
    expect(sanitizeSignals({ utm: { source: "ig", medium: "a&b" } })).toEqual({
      utm: { source: "ig" },
    });
  });

  it("busqueda: un slug fuera de [a-z0-9-] cuenta invalid_payload y no se guarda", async () => {
    const s = setup();
    const out = await s.service.ingestSearch({
      tenantId: TENANT,
      clientIp: IP,
      userAgent: HUMAN_UA,
      body: { locale: "es", locality: "pa_rana", resultCount: 1 },
    });
    expect(out.accepted).toBe(0);
    expect(s.searches).toHaveLength(0);
    expect(out.rejected).toEqual({ invalid_payload: 1 });
  });
});
