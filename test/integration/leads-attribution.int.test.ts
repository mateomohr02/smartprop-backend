import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startLeadsWorld, VISITOR_UA, type LeadsWorld } from "../../test-utils/leads-world.js";

type Tenant = "a" | "b";

interface LeadRow {
  channel: string | null;
  platform: string | null;
  campaign: string | null;
  visitorDayHash: string | null;
}

const IP = "203.0.113.90";
const OTHER_IP = "203.0.113.91";

const entry = (utm: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  type: "page_view",
  pageType: "home",
  locale: "es",
  signals: { utm },
  ...extra,
});
/** El visitante ya navego dentro del sitio: eventos SIN senales (no son de entrada). */
const detailView = (listingId: string) => ({
  type: "property_view",
  pageType: "property_detail",
  listingId,
  locale: "es",
});

/**
 * Atribucion del lead por el visitante (BUG-M5-06-1, L03 + L05, D3): el lead se une al evento de ENTRADA del mismo
 * visitante y dia por el hash diario (misma funcion y misma sal que la ingesta), sin cookies ni storage, y la IP y el
 * user-agent no se guardan. Postgres real con RLS, dos tenants, el cableado de produccion de `leads` y `metrics`.
 */
describe("atribucion del lead por el hash diario del visitante (BUG-M5-06-1)", () => {
  let world: LeadsWorld;
  beforeAll(async () => {
    world = await startLeadsWorld({
      security: { metrics: {} },
      metricPartitions: { from: "2026-11-10", to: "2026-11-13" },
    });
  }, 240_000);
  beforeEach(async () => {
    await world.reset();
    world.h.clock.set("2026-11-11T12:00:00Z");
  });
  afterAll(async () => {
    await world?.close();
  });

  const leads = (tenant: Tenant, email?: string): Promise<LeadRow[]> =>
    world.q<LeadRow>(
      `SELECT l."channel", l."platform", l."campaign", l."visitorDayHash" FROM "Lead" l
       JOIN "Contact" c ON c."id" = l."contactId"
       WHERE l."tenantId" = $1 AND ($2::text IS NULL OR c."emailNorm" = $2) ORDER BY l."createdAt"`,
      [world.tenantId[tenant], email ?? null],
    );
  const eventHashes = async (tenant: Tenant): Promise<string[]> =>
    (
      await world.q<{ h: string }>(
        `SELECT DISTINCT "visitorDayHash" AS h FROM "MetricEvent" WHERE "tenantId" = $1`,
        [world.tenantId[tenant]],
      )
    ).map((row) => row.h);
  const enter = async (tenant: Tenant, events: unknown[], ip = IP): Promise<void> => {
    expect((await world.postEvents(tenant, events, { clientIp: ip })).status).toBe(204);
  };
  const submit = async (tenant: Tenant, fields: Record<string, unknown> = {}, ip = IP) => {
    const res = await world.submit(
      tenant,
      { listingId: world.listingId[tenant], ...fields },
      { clientIp: ip },
    );
    expect(res.status).toBe(201);
  };

  it("entra por ?utm_*, navega al detalle y envia el formulario: el lead hereda canal, plataforma y campania de la entrada y guarda el hash", async () => {
    await enter("a", [
      entry({ source: "instagram", medium: "social", campaign: "Primavera" }),
      detailView(world.listingId.a),
    ]);
    await submit("a");
    const [lead] = await leads("a");
    expect(lead).toMatchObject({
      channel: "organic_social",
      platform: "instagram",
      campaign: "primavera",
    });
    // Es el MISMO hash que dejo la ingesta (una sola funcion y una sola sal diaria).
    expect(await eventHashes("a")).toEqual([lead!.visitorDayHash]);
    expect(lead!.visitorDayHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("si el visitante dejo varias entradas el mismo dia, vale la PRIMERA", async () => {
    await enter("a", [entry({ source: "instagram", medium: "social", campaign: "Primera" })]);
    world.h.clock.advance(30_000);
    await enter("a", [
      entry({ source: "google", medium: "cpc", campaign: "Segunda" }, { pageType: "about" }),
    ]);
    await submit("a");
    expect((await leads("a"))[0]).toMatchObject({ campaign: "primera", platform: "instagram" });
  });

  it("sin evento de entrada del dia el lead queda direct (con su hash, sin campania)", async () => {
    await enter("a", [detailView(world.listingId.a)]); // hay eventos, pero ninguno de entrada
    await submit("a");
    const [lead] = await leads("a");
    expect(lead).toMatchObject({ channel: "direct", platform: null, campaign: null });
    expect(lead!.visitorDayHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("otro visitante (otra IP) no hereda la entrada ajena", async () => {
    await enter(
      "a",
      [entry({ source: "instagram", medium: "social", campaign: "Ajena" })],
      OTHER_IP,
    );
    await submit("a", {}, IP);
    expect((await leads("a"))[0]).toMatchObject({ channel: "direct", campaign: null });
  });

  it("el hash es por tenant: la entrada del mismo visitante en B no atribuye el lead de A (y viceversa)", async () => {
    await enter("b", [entry({ source: "instagram", medium: "social", campaign: "DeB" })]);
    await submit("a", { email: "en-a@example.com" });
    await submit("b", { email: "en-b@example.com" });
    expect((await leads("a"))[0]).toMatchObject({ channel: "direct", campaign: null });
    expect((await leads("b"))[0]).toMatchObject({ channel: "organic_social", campaign: "deb" });
    // Los hashes del mismo visitante en cada tenant son distintos.
    expect((await leads("a"))[0]!.visitorDayHash).not.toBe((await leads("b"))[0]!.visitorDayHash);
  });

  it("dias distintos (sal distinta): una entrada de ayer no atribuye el lead de hoy", async () => {
    await enter("a", [entry({ source: "instagram", medium: "social", campaign: "Ayer" })]);
    world.h.clock.set("2026-11-12T12:00:00Z");
    await submit("a");
    const [lead] = await leads("a");
    expect(lead).toMatchObject({ channel: "direct", campaign: null });
    expect(await eventHashes("a")).not.toContain(lead!.visitorDayHash);
  });

  it("un user-agent distinto es otro visitante (el hash incluye el user-agent)", async () => {
    await enter("a", [entry({ source: "instagram", medium: "social", campaign: "Ua" })]);
    const res = await world.submit(
      "a",
      { listingId: world.listingId.a },
      { clientIp: IP, userAgent: `${VISITOR_UA} Otro` },
    );
    expect(res.status).toBe(201);
    expect((await leads("a"))[0]).toMatchObject({ channel: "direct" });
  });

  it("sin user-agent firmado no hay union: cae a las senales del propio formulario y no se guarda hash", async () => {
    await enter("a", [entry({ source: "instagram", medium: "social", campaign: "SinUa" })]);
    const res = await world.submit(
      "a",
      { listingId: world.listingId.a },
      { clientIp: IP, userAgent: null },
    );
    expect(res.status).toBe(201);
    expect((await leads("a"))[0]).toMatchObject({ channel: "direct", visitorDayHash: null });
  });

  it("un reenvio sobre un lead abierto no cambia su atribucion original", async () => {
    await enter("a", [entry({ source: "instagram", medium: "social", campaign: "Original" })]);
    await submit("a");
    world.h.clock.advance(60_000);
    await enter("a", [
      entry({ source: "google", medium: "cpc", campaign: "Nueva" }, { pageType: "about" }),
    ]);
    await submit("a");
    const rows = await leads("a");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ campaign: "original", platform: "instagram" });
  });

  it("privacidad: ni la IP ni el user-agent quedan en ninguna tabla de datos del tenant", async () => {
    await enter("a", [entry({ source: "instagram", medium: "social", campaign: "Priv" })]);
    await submit("a");
    for (const table of [
      "Lead",
      "Contact",
      "LeadActivity",
      "Consent",
      "OutboxJob",
      "MetricEvent",
    ]) {
      const dump = JSON.stringify(
        await world.q(`SELECT t.* FROM "${table}" t WHERE t."tenantId" = $1`, [world.tenantId.a]),
      );
      expect(dump).not.toContain(IP);
      expect(dump).not.toContain("iPhone");
    }
  });

  it("el panel (GET /leads) y los filtros por canal ven la atribucion unida", async () => {
    await enter("a", [entry({ source: "instagram", medium: "social", campaign: "Panel" })]);
    await submit("a");
    const res = await world.get("agentA", "/api/v1/leads?channel=organic_social");
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body.data)).toContain("organic_social");
    expect(JSON.stringify(res.body.data)).not.toContain("visitorDayHash");
  });
});
