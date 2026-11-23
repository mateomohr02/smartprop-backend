import type { BeaconEvent } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import type {
  RecentVisitorEvent,
  MetricEventInsert,
  MetricIngestRepository,
  RejectionCounts,
} from "../../db/repositories/metric-ingest.repository.js";
import { FakeClock } from "../../shared/clock/index.js";
import {
  DEFAULT_METRICS_CONFIG,
  MAX_SEARCH_IMPRESSIONS_PER_BATCH,
  MAX_SEARCH_IMPRESSIONS_PER_VISITOR_PER_MINUTE,
} from "./metrics.config.js";
import { createMetricsIngestService } from "./metrics.ingest.service.js";
import type { DailySaltProvider } from "./metrics.visitor.js";

/**
 * D33 (`entry` del page_view) y D34 (`search_impression` a contadores diarios). El repositorio es un fake en memoria: la
 * base real (UPSERT, RLS, guard) se prueba en `test/integration/metrics-d33-d34.int.test.ts` y en la suite de aislamiento.
 */

const TENANT = "11111111-1111-4111-8111-111111111111";
const LISTING = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const FOREIGN = "55555555-5555-4555-8555-555555555555";
const IP = "203.0.113.77";
const HUMAN_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const BOT_UA = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const NOW = "2026-11-14T15:30:00.000Z";

interface Options {
  /** Eventos que el visitante ya tiene guardados en el ultimo minuto (otros requests). */
  recent?: RecentVisitorEvent[];
  published?: string[];
  timezone?: string;
}

function setup(options: Options = {}, config = DEFAULT_METRICS_CONFIG) {
  const events: MetricEventInsert[] = [];
  const rejections: RejectionCounts[] = [];
  const impressions: Array<{ day: string; counts: Map<string, number> }> = [];
  const repository: MetricIngestRepository = {
    lockVisitor: () => Promise.resolve(),
    recentVisitorEvents: () => Promise.resolve(options.recent ?? []),
    recentSearchKeys: () => Promise.resolve([]),
    insertEvents: (rows) => {
      events.push(...rows);
      return Promise.resolve();
    },
    insertSearch: () => Promise.resolve(),
    recordRejections: (_tenant, _day, counts) => {
      rejections.push(counts);
      return Promise.resolve();
    },
    ownHosts: () => Promise.resolve([]),
    tenantTimezone: () => Promise.resolve(options.timezone ?? "America/Argentina/Cordoba"),
    publishedListingIds: (_tenant, ids) =>
      Promise.resolve(ids.filter((id) => (options.published ?? []).includes(id))),
    addImpressions: (_tenant, day, counts) => {
      impressions.push({ day, counts: new Map(counts) });
      return Promise.resolve();
    },
  };
  const salts: DailySaltProvider = {
    saltFor: (day) => Promise.resolve(day.replaceAll("-", "").padEnd(64, "0")),
  };
  const clock = new FakeClock(NOW);
  const service = createMetricsIngestService({ repository, clock, salts, config });
  const ingest = (events: unknown[], userAgent = HUMAN_UA) =>
    service.ingestEvents({
      tenantId: TENANT,
      clientIp: IP,
      body: { events, context: { userAgent, country: "AR", region: "S" } },
    });
  const rejectedTotal = (): RejectionCounts =>
    rejections.reduce<RejectionCounts>((acc, counts) => {
      for (const [reason, n] of Object.entries(counts))
        acc[reason as keyof RejectionCounts] = (acc[reason as keyof RejectionCounts] ?? 0) + n;
      return acc;
    }, {});
  return { events, impressions, clock, ingest, rejectedTotal };
}

const pageView = (extra: Partial<BeaconEvent> = {}): BeaconEvent => ({
  type: "page_view",
  pageType: "home",
  locale: "es",
  ...extra,
});

describe("D33 · visitas: el indicador `entry` del page_view", () => {
  it("guarda `entry` tal cual lo manda el sitio; ausente queda en null (= entrada, como antes de D33)", async () => {
    const s = setup();
    await s.ingest([
      pageView({ entry: true }),
      pageView({ pageType: "listing", entry: false }),
      pageView({ pageType: "contact" }),
    ]);
    expect(s.events.map((row) => [row.pageType, row.entry])).toEqual([
      ["home", true],
      ["listing", false],
      ["contact", null],
    ]);
  });

  it("un evento que no es page_view nunca guarda `entry`", async () => {
    const s = setup();
    await s.ingest([{ type: "whatsapp_click", pageType: "home", locale: "es" }]);
    expect(s.events[0]!.entry).toBeNull();
  });

  it("`entry` en un evento que no es page_view es payload invalido (contrato)", async () => {
    const s = setup();
    const out = await s.ingest([
      { type: "whatsapp_click", pageType: "home", locale: "es", entry: true },
    ]);
    expect(out.accepted).toBe(0);
    expect(out.rejected).toEqual({ invalid_payload: 1 });
  });
});

describe("D34 · search_impression: apariciones en resultados", () => {
  const impression = (listingIds: string[]) => ({
    type: "search_impression",
    pageType: "listing",
    locale: "es",
    listingIds,
  });

  it("no guarda un evento crudo: suma 1 al contador de cada publicacion publicada del tenant", async () => {
    const s = setup({ published: [LISTING, OTHER] });
    const out = await s.ingest([impression([LISTING, OTHER])]);
    expect(out.accepted).toBe(1);
    // Una fila LIVIANA de frecuencia (sin publicacion): cuenta en el tope por visitante entre requests.
    expect(s.events).toHaveLength(1);
    expect(s.events[0]).toMatchObject({
      eventType: "search_impression",
      listingId: null,
      postId: null,
      section: null,
      entry: null,
      channel: null,
    });
    expect(s.impressions).toHaveLength(1);
    expect(s.impressions[0]!.counts).toEqual(
      new Map([
        [LISTING, 1],
        [OTHER, 1],
      ]),
    );
  });

  it("descarta en silencio los ids que no son publicaciones publicadas del tenant (sin rechazo ni error)", async () => {
    const s = setup({ published: [LISTING] });
    const out = await s.ingest([impression([LISTING, FOREIGN])]);
    expect(out.rejected).toEqual({});
    expect([...s.impressions[0]!.counts.keys()]).toEqual([LISTING]);
  });

  it("si ningun id es valido no escribe nada", async () => {
    const s = setup({ published: [] });
    const out = await s.ingest([impression([FOREIGN])]);
    expect(out.rejected).toEqual({});
    expect(s.impressions).toHaveLength(0);
  });

  it("el dia del contador es el de Tenant.timezone: 23:30 en Cordoba aun es el dia anterior al UTC", async () => {
    const before = setup({ published: [LISTING] });
    before.clock.set("2026-11-14T02:30:00.000Z"); // 23:30 del 13 en Cordoba
    await before.ingest([impression([LISTING])]);
    expect(before.impressions[0]!.day).toBe("2026-11-13");
    const after = setup({ published: [LISTING] });
    after.clock.set("2026-11-14T03:00:00.000Z"); // 00:00 del 14 en Cordoba
    await after.ingest([impression([LISTING])]);
    expect(after.impressions[0]!.day).toBe("2026-11-14");
  });

  it("la misma pagina de resultados repetida en un lote cuenta una vez (duplicate); paginas distintas suman", async () => {
    const s = setup({ published: [LISTING, OTHER] });
    const out = await s.ingest([
      impression([LISTING]),
      impression([LISTING]),
      impression([LISTING, OTHER]),
    ]);
    expect(out.rejected).toEqual({ duplicate: 1 });
    expect(s.impressions[0]!.counts).toEqual(
      new Map([
        [LISTING, 2],
        [OTHER, 1],
      ]),
    );
  });

  it("respeta los filtros de D3: un bot no suma apariciones", async () => {
    const s = setup({ published: [LISTING] });
    const out = await s.ingest([impression([LISTING])], BOT_UA);
    expect(out.rejected).toEqual({ bot_user_agent: 1 });
    expect(s.impressions).toHaveLength(0);
  });

  it("respeta el limite de frecuencia del visitante: cada evento de apariciones cuenta como uno", async () => {
    const s = setup(
      { published: [LISTING, OTHER] },
      { ...DEFAULT_METRICS_CONFIG, visitorMaxEventsPerMinute: 1 },
    );
    const out = await s.ingest([impression([LISTING]), impression([OTHER])]);
    expect(out.rejected).toEqual({ visitor_rate_exceeded: 1 });
    expect([...s.impressions[0]!.counts.keys()]).toEqual([LISTING]);
  });

  const FILL = (n: number): string[] =>
    Array.from(
      { length: n },
      (_, i) => `${String(i).padStart(8, "0")}-0000-4000-8000-000000000000`,
    );
  const earlier = (): RecentVisitorEvent => ({
    eventType: "search_impression",
    pageType: "listing",
    section: null,
    listingId: null,
    postId: null,
    occurredAt: new Date("2026-11-14T15:29:40.000Z"),
  });

  it("tope por LOTE: a lo sumo 3 search_impression; el excedente se rechaza y no suma ni deja fila", async () => {
    const ids = FILL(5);
    const s = setup({ published: ids });
    const out = await s.ingest(ids.map((id) => impression([id])));
    expect(MAX_SEARCH_IMPRESSIONS_PER_BATCH).toBe(3);
    expect(out.accepted).toBe(3);
    expect(out.rejected).toEqual({ visitor_rate_exceeded: 2 });
    expect([...s.impressions[0]!.counts.keys()]).toEqual(ids.slice(0, 3));
    expect(s.events.filter((row) => row.eventType === "search_impression")).toHaveLength(3);
  });

  it("tope por VISITANTE y minuto entre requests: las filas livianas ya guardadas cuentan y el excedente no suma", async () => {
    expect(MAX_SEARCH_IMPRESSIONS_PER_VISITOR_PER_MINUTE).toBe(10);
    const s = setup({
      published: [LISTING, OTHER],
      recent: Array.from({ length: MAX_SEARCH_IMPRESSIONS_PER_VISITOR_PER_MINUTE - 1 }, earlier),
    });
    const out = await s.ingest([impression([LISTING]), impression([OTHER])]);
    expect(out.accepted).toBe(1); // la decima entra, la undecima no
    expect(out.rejected).toEqual({ visitor_rate_exceeded: 1 });
    expect([...s.impressions[0]!.counts.keys()]).toEqual([LISTING]);

    const full = setup({
      published: [LISTING],
      recent: Array.from({ length: MAX_SEARCH_IMPRESSIONS_PER_VISITOR_PER_MINUTE }, earlier),
    });
    const blocked = await full.ingest([impression([LISTING])]);
    expect(blocked.accepted).toBe(0);
    expect(blocked.rejected).toEqual({ visitor_rate_exceeded: 1 });
    expect(full.impressions).toHaveLength(0);
    expect(full.events).toHaveLength(0);
  });

  it("los search_impression previos no frenan otros eventos del visitante (el tope propio no es el general)", async () => {
    const s = setup({
      recent: Array.from({ length: MAX_SEARCH_IMPRESSIONS_PER_VISITOR_PER_MINUTE }, earlier),
    });
    const out = await s.ingest([pageView()]);
    expect(out.accepted).toBe(1);
  });

  it("un evento mal formado (sin listingIds) es payload invalido y no suma", async () => {
    const s = setup({ published: [LISTING] });
    const out = await s.ingest([{ type: "search_impression", pageType: "listing", locale: "es" }]);
    expect(out.rejected).toEqual({ invalid_payload: 1 });
    expect(s.impressions).toHaveLength(0);
  });

  it("no guarda IP ni user-agent en el contador", async () => {
    const s = setup({ published: [LISTING] });
    await s.ingest([impression([LISTING])]);
    const everything = JSON.stringify(s.impressions.map((i) => [i.day, [...i.counts]]));
    expect(everything).not.toContain(IP);
    expect(everything).not.toContain("iPhone");
    expect(s.rejectedTotal()).toEqual({});
  });
});
