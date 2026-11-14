import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  diffSnapshots,
  snapshotTenant,
  startIsolationWorld,
  type TenantKey,
} from "../../test-utils/isolation-world.js";

const EVENTS = "/api/v1/public/events";
const SEARCHES = "/api/v1/public/searches";
const IP = "203.0.113.55";
const UA = "Mozilla/5.0 (X11; Linux x86_64) Firefox/126.0";
const BOT = "Googlebot/2.1 (+http://www.google.com/bot.html)";

const world = await startIsolationWorld();
afterAll(async () => {
  await world.stop();
});
beforeEach(async () => {
  await world.reset();
});

const tenantId = (key: TenantKey): string => world.seed[key].id;

function post(
  path: string,
  body: unknown,
  options: { as?: TenantKey; declare?: TenantKey; ip?: string; ua?: string } = {},
) {
  const signer = options.as ?? "a";
  const text = JSON.stringify(body);
  const headers = world.signedHeaders({
    method: "POST",
    url: path,
    declaredTenantId: tenantId(options.declare ?? signer),
    signWith: signer,
    body: text,
    clientIp: options.ip ?? IP,
    ...(options.ua === undefined ? {} : { userAgent: options.ua }),
  });
  let req = request(world.app).post(path).set("Content-Type", "application/json");
  for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
  return req.send(text);
}

const batch = (userAgent = UA, extra: Record<string, unknown> = {}) => ({
  events: [{ type: "page_view", pageType: "home", locale: "es", ...extra }],
  context: { userAgent },
});

async function metricRows(key: TenantKey) {
  const q = (table: string) =>
    world.migrator.query<{ n: string }>(
      `SELECT count(*) AS n FROM "${table}" WHERE "tenantId" = $1`,
      [tenantId(key)],
    );
  const [events, rejections, searches] = await Promise.all([
    q("MetricEvent"),
    q("MetricRejection"),
    q("SearchEvent"),
  ]);
  return {
    events: Number(events.rows[0]!.n),
    rejections: Number(rejections.rows[0]!.n),
    searches: Number(searches.rows[0]!.n),
  };
}

describe("aislamiento · ingesta de metricas (M6-02)", () => {
  it("SEC-01/02: los eventos, rechazos y busquedas de A caen solo en A; B no cambia", async () => {
    const before = await snapshotTenant(world.migrator, tenantId("b"));
    const seededA = await metricRows("a");
    expect((await post(EVENTS, batch())).status).toBe(204);
    expect((await post(EVENTS, batch(BOT))).status).toBe(204); // rechazo
    expect((await post(SEARCHES, { locale: "es", resultCount: 1 }, { ua: UA })).status).toBe(204);
    const afterA = await metricRows("a");
    expect(afterA.events).toBeGreaterThan(seededA.events);
    expect(afterA.rejections).toBeGreaterThan(0);
    expect(afterA.searches).toBeGreaterThan(seededA.searches);
    expect(diffSnapshots(before, await snapshotTenant(world.migrator, tenantId("b")))).toEqual([]);
  });

  it("SEC-02: la firma de A declarando el tenant B (o al reves) es 401 y no escribe en ninguno", async () => {
    const a0 = await metricRows("a");
    const b0 = await metricRows("b");
    for (const path of [EVENTS, SEARCHES]) {
      const body = path === EVENTS ? batch() : { locale: "es", resultCount: 1 };
      const ua = path === SEARCHES ? UA : undefined;
      expect((await post(path, body, { as: "a", declare: "b", ua })).status, path).toBe(401);
      expect((await post(path, body, { as: "b", declare: "a", ua })).status, path).toBe(401);
    }
    expect(await metricRows("a")).toEqual(a0);
    expect(await metricRows("b")).toEqual(b0);
  });

  it("el tenantId del cuerpo no manda: con la firma de A, un cuerpo que nombra a B no escribe en B", async () => {
    const before = await snapshotTenant(world.migrator, tenantId("b"));
    await post(EVENTS, { ...batch(), tenantId: tenantId("b") }, { as: "a" });
    expect(diffSnapshots(before, await snapshotTenant(world.migrator, tenantId("b")))).toEqual([]);
  });

  it("el mismo visitante (misma IP y user-agent) tiene un hash distinto en cada tenant", async () => {
    await post(EVENTS, batch(), { as: "a" });
    await post(EVENTS, batch(), { as: "b" });
    const { rows } = await world.migrator.query<{ tenantId: string; visitorDayHash: string }>(
      `SELECT "tenantId", "visitorDayHash" FROM "MetricEvent"
       WHERE "occurredAt" = $1`,
      [world.clock.now()],
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]!.visitorDayHash).not.toBe(rows[1]!.visitorDayHash);
  });

  it("la deduplicacion y la frecuencia son por tenant: lo ya visto en A no descarta el mismo evento en B", async () => {
    expect((await post(EVENTS, batch(), { as: "a" })).status).toBe(204);
    expect((await post(EVENTS, batch(), { as: "a" })).status).toBe(204); // duplicado en A
    expect((await post(EVENTS, batch(), { as: "b" })).status).toBe(204);
    const count = async (key: TenantKey) =>
      Number(
        (
          await world.migrator.query<{ n: string }>(
            `SELECT count(*) AS n FROM "MetricEvent" WHERE "tenantId" = $1 AND "occurredAt" = $2`,
            [tenantId(key), world.clock.now()],
          )
        ).rows[0]!.n,
      );
    expect(await count("a")).toBe(1);
    expect(await count("b")).toBe(1);
    const dup = await world.migrator.query<{ tenantId: string; count: number }>(
      `SELECT "tenantId", "count" FROM "MetricRejection" WHERE "reason" = 'duplicate'`,
    );
    expect(dup.rows).toEqual([{ tenantId: tenantId("a"), count: 1 }]);
  });
});
