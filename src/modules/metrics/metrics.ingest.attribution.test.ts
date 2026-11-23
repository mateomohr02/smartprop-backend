import { describe, expect, it } from "vitest";
import type {
  MetricEventInsert,
  MetricIngestRepository,
} from "../../db/repositories/metric-ingest.repository.js";
import { FakeClock } from "../../shared/clock/index.js";
import { DEFAULT_METRICS_CONFIG } from "./metrics.config.js";
import { createMetricsIngestService } from "./metrics.ingest.service.js";

/**
 * D34 · atribucion de cualquier evento que traiga `signals` (el sitio reenvia las de la ENTRADA de la carga, desde memoria).
 * Misma clasificacion (`classifyTraffic`) y mismos filtros de spam de referrer que el evento de entrada.
 */
const TENANT = "11111111-1111-4111-8111-111111111111";
const LISTING = "33333333-3333-4333-8333-333333333333";
const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";

function setup() {
  const events: MetricEventInsert[] = [];
  const repository: MetricIngestRepository = {
    lockVisitor: () => Promise.resolve(),
    recentVisitorEvents: () => Promise.resolve([]),
    recentSearchKeys: () => Promise.resolve([]),
    insertEvents: (rows) => {
      events.push(...rows);
      return Promise.resolve();
    },
    insertSearch: () => Promise.resolve(),
    recordRejections: () => Promise.resolve(),
    ownHosts: () => Promise.resolve(["inmo.example.com"]),
    tenantTimezone: () => Promise.resolve("America/Argentina/Cordoba"),
    publishedListingIds: () => Promise.resolve([]),
    addImpressions: () => Promise.resolve(),
  };
  const service = createMetricsIngestService({
    repository,
    clock: new FakeClock("2026-11-14T15:30:00.000Z"),
    salts: { saltFor: (day) => Promise.resolve(day.replaceAll("-", "").padEnd(64, "0")) },
    config: DEFAULT_METRICS_CONFIG,
  });
  const ingest = (list: unknown[]) =>
    service.ingestEvents({
      tenantId: TENANT,
      clientIp: "203.0.113.9",
      body: { events: list, context: { userAgent: UA } },
    });
  return { events, ingest };
}

const signals = {
  utm: { source: "instagram", medium: "social", campaign: "Verano" },
};

describe("D34 · atribucion en eventos posteriores a la entrada", () => {
  it("un property_view con signals queda en la campania y el canal de la entrada", async () => {
    const s = setup();
    await s.ingest([
      { type: "property_view", pageType: "listing", locale: "es", listingId: LISTING, signals },
    ]);
    expect(s.events[0]).toMatchObject({
      eventType: "property_view",
      channel: "organic_social",
      platform: "instagram",
      campaign: "verano",
    });
  });

  it("un page_view interno (entry:false) con signals tambien se atribuye, pero no es una entrada", async () => {
    const s = setup();
    await s.ingest([
      { type: "page_view", pageType: "listing", locale: "es", entry: false, signals },
    ]);
    expect(s.events[0]).toMatchObject({
      entry: false,
      channel: "organic_social",
      campaign: "verano",
    });
  });

  it("sin signals queda sin atribucion", async () => {
    const s = setup();
    await s.ingest([
      { type: "property_view", pageType: "listing", locale: "es", listingId: LISTING },
    ]);
    expect(s.events[0]).toMatchObject({ channel: null, platform: null, campaign: null });
  });

  it("la misma clasificacion: referrer propio no es origen; un valor UTM inocuo-invalido se ignora", async () => {
    const s = setup();
    await s.ingest([
      {
        type: "property_view",
        pageType: "listing",
        locale: "es",
        listingId: LISTING,
        signals: { referrerHost: "inmo.example.com" },
      },
    ]);
    expect(s.events[0]!.channel).toBe("direct");
    expect(s.events[0]!.campaign).toBeNull();
  });

  it("los mismos filtros de spam de referrer: un referrer bloqueado descarta el evento", async () => {
    const s = setup();
    const out = await s.ingest([
      {
        type: "property_view",
        pageType: "listing",
        locale: "es",
        listingId: LISTING,
        signals: { referrerHost: "semalt.com" },
      },
    ]);
    expect(out.accepted).toBe(0);
    expect(s.events).toHaveLength(0);
  });

  it("el esquema no admite datos personales en signals: claves desconocidas o valores con caracteres fuera del conjunto", async () => {
    const s = setup();
    const out = await s.ingest([
      {
        type: "property_view",
        pageType: "listing",
        locale: "es",
        listingId: LISTING,
        signals: { email: "ana@example.com" },
      },
      {
        type: "property_view",
        pageType: "listing",
        locale: "es",
        listingId: LISTING,
        signals: { clickId: "valor-del-gclid-123" },
      },
    ]);
    expect(out.accepted).toBe(0);
    expect(out.rejected).toEqual({ invalid_payload: 2 });
    // Un UTM con "@" no se guarda: se ignora (el evento sigue valiendo, sin esa etiqueta).
    await s.ingest([
      {
        type: "property_view",
        pageType: "listing",
        locale: "es",
        listingId: LISTING,
        signals: { utm: { source: "instagram", campaign: "ana@example.com" } },
      },
    ]);
    expect(s.events.at(-1)!.campaign).toBeNull();
  });
});
