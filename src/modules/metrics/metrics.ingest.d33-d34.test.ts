import type { BeaconEvent } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import type {
  MetricEventInsert,
  MetricIngestRepository,
  RejectionCounts,
} from "../../db/repositories/metric-ingest.repository.js";
import { FakeClock } from "../../shared/clock/index.js";
import { DEFAULT_METRICS_CONFIG } from "./metrics.config.js";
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
  published?: string[];
  timezone?: string;
}

function setup(options: Options = {}, config = DEFAULT_METRICS_CONFIG) {
  const events: MetricEventInsert[] = [];
  const rejections: RejectionCounts[] = [];
  const impressions: Array<{ day: string; counts: Map<string, number> }> = [];
  const repository: MetricIngestRepository = {
    lockVisitor: () => Promise.resolve(),
    recentVisitorEvents: () => Promise.resolve([]),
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
    expect(s.events).toHaveLength(0);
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
