import request from "supertest";
import { ListingImpressionDayModel } from "../../src/db/models/index.js";
import { TenantGuardError } from "../../src/db/tenant-guard.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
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

describe("aislamiento · resumen y panel de metricas (M6-03)", () => {
  const SUMMARY_TABLES = [
    "MetricEvent",
    "MetricSummary",
    "SearchSummary",
    "MetricSummaryDay",
    "ListingImpressionDay",
    "SearchEvent",
    "MetricRejection",
  ] as const;

  const APP_CAN_DELETE: ReadonlySet<string> = new Set([
    "MetricEvent",
    "SearchEvent",
    "MetricRejection",
  ]);

  it("D20: ni superadmin ni system leen, insertan ni borran metricas, resumenes o marcadores (aunque fijen un tenant)", async () => {
    for (const role of ["superadmin", "system"] as const) {
      for (const table of SUMMARY_TABLES) {
        await inContext(world.appClient, { role }, async (c) => {
          expect((await c.query(`SELECT 1 FROM "${table}"`)).rowCount, `${role} lee ${table}`).toBe(
            0,
          );
        });
        // El rol de tenant plano es el unico que ve filas: con `app.role` y un tenant fijado a la vez tampoco.
        await inContext(world.appClient, { role, tenantId: world.seed.a.id }, async (c) => {
          expect(
            (await c.query(`SELECT 1 FROM "${table}"`)).rowCount,
            `${role} con tenant lee ${table}`,
          ).toBe(0);
          // Los resumenes y el marcador no se borran nunca (permanentes): `app` ni siquiera tiene DELETE.
          if (APP_CAN_DELETE.has(table)) {
            expect(
              (await c.query(`DELETE FROM "${table}"`)).rowCount,
              `${role} con tenant borra ${table}`,
            ).toBe(0);
          } else {
            await expectSqlState(c.query(`DELETE FROM "${table}"`), "42501");
          }
        });
      }
      await inContext(world.appClient, { role }, async (c) => {
        await expectSqlState(
          c.query(
            `INSERT INTO "MetricSummary" ("tenantId","day","eventType","count","uniqueVisitors","entries")
             VALUES ($1, CURRENT_DATE, 'page_view', 1, 1, 0)`,
            [world.seed.a.id],
          ),
          "42501",
        );
      });
    }
  });

  it("SEC-10: sin app.tenant_id el rol app no ve resumenes ni marcadores, aunque tengan datos", async () => {
    for (const table of [
      "MetricSummary",
      "SearchSummary",
      "MetricSummaryDay",
      "ListingImpressionDay",
    ] as const) {
      const { rows } = await world.migrator.query<{ n: string }>(
        `SELECT count(*) AS n FROM "${table}"`,
      );
      expect(Number(rows[0]!.n), `${table} sembrada`).toBeGreaterThan(0);
      await inContext(world.appClient, null, async (c) => {
        expect((await c.query(`SELECT 1 FROM "${table}"`)).rowCount, table).toBe(0);
      });
    }
  });

  it("SEC-01 · tiempo real: el panel EN VIVO de A (dia sin resumir) nunca ve el crudo de B, ni sus busquedas ni su ultimo marcador", async () => {
    const day = "2026-11-11"; // el dia del reloj falso del mundo: sin marcador, se calcula en vivo del crudo
    const at = `${day}T12:00:00Z`;
    const hash = (label: string): string => "ab".repeat(30) + label.padStart(4, "0");
    const insertEvent = (key: TenantKey, campaign: string, visitor: string) =>
      world.migrator.query(
        `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","pageType","channel","platform","campaign",
           "device","locale","visitorDayHash","occurredAt")
         VALUES (gen_random_uuid(), $1, $2::date, 'page_view', 'home', 'organic_social', 'instagram', $3,
                 'desktop', 'es', $4, $5::timestamptz)`,
        [tenantId(key), day, campaign, hash(visitor), at],
      );
    await world.migrator.query(`DELETE FROM "MetricSummaryDay" WHERE "day" >= $1::date`, [day]);
    await insertEvent("a", "live-campania-a", "0001");
    await insertEvent("b", "live-campania-b", "0002");
    await insertEvent("b", "live-campania-b", "0003");
    await world.migrator.query(
      `INSERT INTO "SearchEvent" ("tenantId","day","occurredAt","visitorDayHash","filtersKey","locale","operation","resultCount")
       VALUES ($1,$2::date,$3::timestamptz,$4,'live-filters-b','es','sale',0)`,
      [tenantId("b"), day, at, hash("0004")],
    );
    try {
      const before = await snapshotTenant(world.migrator, tenantId("b"));
      const get = (path: string) =>
        request(world.app)
          .get(path)
          .set("Authorization", `Bearer ${world.panelToken("a", "owner")}`);
      const range = `from=2026-11-10&to=${day}`;
      const overview = await get(`/api/v1/metrics/overview?${range}`);
      expect(overview.status).toBe(200);
      // Solo el evento de A (el sembrado por la suite cae en el dia real de la base, fuera de este rango).
      expect(overview.body.data.totals.pageViews).toBe(1);
      const traffic = await get(`/api/v1/metrics/traffic?${range}&groupBy=campaign`);
      expect(traffic.status).toBe(200);
      expect(JSON.stringify(traffic.body)).toContain("live-campania-a");
      expect(JSON.stringify(traffic.body)).not.toContain("live-campania-b");
      const unmet = await get(`/api/v1/metrics/searches/unmet?${range}`);
      expect(unmet.status).toBe(200);
      expect(unmet.body.data.items).toEqual([]);
      // La vista en vivo no escribe nada en B (ni en A: es solo lectura).
      expect(diffSnapshots(before, await snapshotTenant(world.migrator, tenantId("b")))).toEqual(
        [],
      );
    } finally {
      await world.migrator.query(
        `DELETE FROM "MetricEvent" WHERE "campaign" IN ('live-campania-a','live-campania-b');
         DELETE FROM "SearchEvent" WHERE "filtersKey" = 'live-filters-b'`,
      );
    }
  });

  it("SEC-01 · tiempo real: las visitas en vivo del listado de propiedades y las metricas por nota de A no ven el crudo de B", async () => {
    const day = "2026-11-11"; // el dia del reloj falso: sin marcador, se calcula en vivo
    const at = `${day}T12:00:00Z`;
    const hash = (label: string): string => "cd".repeat(30) + label.padStart(4, "0");
    const insert = (
      key: TenantKey,
      type: string,
      ids: { listingId?: string; postId?: string },
      visitor: string,
    ) =>
      world.migrator.query(
        `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","pageType","listingId","postId","device","locale",
           "visitorDayHash","occurredAt")
         VALUES (gen_random_uuid(), $1, $2::date, $3, $4, $5, $6, 'desktop', 'es', $7, $8::timestamptz)`,
        [
          tenantId(key),
          day,
          type,
          type === "property_view" ? "property_detail" : "post_detail",
          ids.listingId ?? null,
          ids.postId ?? null,
          hash(visitor),
          at,
        ],
      );
    await world.migrator.query(`DELETE FROM "MetricSummaryDay" WHERE "day" >= $1::date`, [day]);
    const listingA = world.seed.a.listingId;
    const listingB = world.seed.b.listingId;
    const postA = world.seed.a.postId;
    const postB = world.seed.b.postId;
    await insert("a", "property_view", { listingId: listingA }, "0001");
    for (const visitor of ["0002", "0003", "0004"]) {
      await insert("b", "property_view", { listingId: listingB }, visitor);
      await insert("b", "post_view", { postId: postB }, visitor);
    }
    await insert("a", "post_view", { postId: postA }, "0005");
    try {
      const before = await snapshotTenant(world.migrator, tenantId("b"));
      const asA = (path: string) =>
        request(world.app)
          .get(path)
          .set("Authorization", `Bearer ${world.panelToken("a", "owner")}`);
      const listings = await asA("/api/v1/listings");
      expect(listings.status).toBe(200);
      const items = listings.body.data.items as Array<{ id: string; visits30d: number }>;
      expect(items.find((item) => item.id === listingA)?.visits30d).toBe(1);
      expect(listings.text).not.toContain(listingB);
      const posts = await asA(`/api/v1/metrics/posts?from=2026-11-10&to=${day}`);
      expect(posts.status).toBe(200);
      expect(posts.body.data.totals.views).toBe(1);
      expect(posts.text).not.toContain(postB);
      expect(diffSnapshots(before, await snapshotTenant(world.migrator, tenantId("b")))).toEqual(
        [],
      );
    } finally {
      await world.migrator.query(`DELETE FROM "MetricEvent" WHERE "visitorDayHash" LIKE 'cdcd%'`);
    }
  });

  it("la retencion (DELETE de MetricEvent) con el tenant A no toca los eventos de B", async () => {
    const before = await snapshotTenant(world.migrator, tenantId("b"));
    await inContext(world.appClient, { tenantId: tenantId("a") }, async (c) => {
      expect((await c.query(`DELETE FROM "MetricEvent"`)).rowCount).toBeGreaterThan(0);
      expect((await c.query(`DELETE FROM "SearchEvent"`)).rowCount).toBeGreaterThan(0);
    });
    expect(diffSnapshots(before, await snapshotTenant(world.migrator, tenantId("b")))).toEqual([]);
  });

  it("el superadmin no llega al panel de metricas del tenant (surface panel: 403 por rol)", async () => {
    const res = await request(world.app)
      .get("/api/v1/metrics/overview?from=2026-11-10&to=2026-11-12")
      .set("Authorization", `Bearer ${world.superadminToken()}`);
    expect([401, 403]).toContain(res.status);
    expect(res.text).not.toContain(world.seed.a.metricCampaign);
  });
});

describe("aislamiento · apariciones por publicacion (D34, ListingImpressionDay)", () => {
  const impressions = async (key: TenantKey) =>
    (
      await world.migrator.query<{ listingId: string; count: number }>(
        `SELECT "listingId", "count" FROM "ListingImpressionDay" WHERE "tenantId" = $1 ORDER BY "day"`,
        [tenantId(key)],
      )
    ).rows;
  const impressionEvent = (listingIds: string[]) => ({
    events: [{ type: "search_impression", pageType: "listing", locale: "es", listingIds }],
    context: { userAgent: UA },
  });

  it("la tabla nace con RLS ENABLE + FORCE y una sola politica (la de tenant): ni superadmin ni system", async () => {
    const rls = await world.migrator.query<{ rls: boolean; force: boolean }>(
      `SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
        WHERE relname = 'ListingImpressionDay' AND relkind = 'r'`,
    );
    expect(rls.rows).toEqual([{ rls: true, force: true }]);
    const policies = await world.migrator.query<{ policyname: string }>(
      `SELECT policyname FROM pg_policies WHERE tablename = 'ListingImpressionDay'`,
    );
    expect(policies.rows.map((p) => p.policyname)).toEqual(["tenant_isolation"]);
  });

  it("SEC-01 · A solo lee lo suyo; no puede insertar ni modificar ni borrar filas de B (RLS, aun sin guard)", async () => {
    const seededB = await impressions("b");
    expect(seededB.length).toBeGreaterThan(0);
    await inContext(world.appClient, { tenantId: tenantId("a") }, async (c) => {
      const visible = await c.query<{ tenantId: string }>(
        `SELECT "tenantId" FROM "ListingImpressionDay"`,
      );
      expect(visible.rows.length).toBeGreaterThan(0);
      expect(visible.rows.every((row) => row.tenantId === tenantId("a"))).toBe(true);
      expect(
        (
          await c.query(`UPDATE "ListingImpressionDay" SET "count" = 1 WHERE "tenantId" = $1`, [
            tenantId("b"),
          ])
        ).rowCount,
      ).toBe(0);
    });
    await inContext(world.appClient, { tenantId: tenantId("a") }, async (c) => {
      await expectSqlState(
        c.query(
          `INSERT INTO "ListingImpressionDay" ("tenantId","listingId","day","count") VALUES ($1,$2,CURRENT_DATE,5)`,
          [tenantId("b"), world.seed.b.listingId],
        ),
        "42501",
      );
    });
    await inContext(world.appClient, { tenantId: tenantId("a") }, async (c) => {
      await expectSqlState(c.query(`DELETE FROM "ListingImpressionDay"`), "42501");
    });
    expect(await impressions("b")).toEqual(seededB);
  });

  it("el guard del ORM lanza si la consulta no lleva tenantId (o lleva el de otro tenant)", async () => {
    await withTenantContext(world.sequelize, tenantId("a"), async () => {
      await expect(ListingImpressionDayModel.findAll({})).rejects.toBeInstanceOf(TenantGuardError);
      await expect(
        ListingImpressionDayModel.findAll({ where: { tenantId: tenantId("b") } }),
      ).rejects.toBeInstanceOf(TenantGuardError);
      const own = await ListingImpressionDayModel.findAll({ where: { tenantId: tenantId("a") } });
      expect(own.map((row) => row.listingId)).toEqual([world.seed.a.listingId]);
    });
  });

  it("SEC-02 · la ingesta con ids de publicaciones de B firmada por A se descarta sin error y B no cambia", async () => {
    const before = await snapshotTenant(world.migrator, tenantId("b"));
    const seededA = await impressions("a");
    const res = await post(
      EVENTS,
      impressionEvent([world.seed.b.listingId, world.seed.a.listingId]),
    );
    expect(res.status).toBe(204);
    const afterA = await impressions("a");
    // Solo la publicacion de A sumo (una fila nueva o el incremento de hoy); la de B no aparece en A.
    expect(afterA.every((row) => row.listingId === world.seed.a.listingId)).toBe(true);
    expect(afterA.reduce((sum, row) => sum + row.count, 0)).toBe(
      seededA.reduce((sum, row) => sum + row.count, 0) + 1,
    );
    expect(diffSnapshots(before, await snapshotTenant(world.migrator, tenantId("b")))).toEqual([]);
    // Y al reves: la firma de B con la publicacion de A tampoco suma en A.
    const beforeA = await impressions("a");
    expect(
      (await post(EVENTS, impressionEvent([world.seed.a.listingId]), { as: "b" })).status,
    ).toBe(204);
    expect(await impressions("a")).toEqual(beforeA);
  });

  it("los filtros publicos de D32 nunca devuelven publicaciones de otro tenant (mismo catalogo global, mismo slug)", async () => {
    const path = "/api/v1/public/listings";
    const get = (query: string, as: TenantKey) => {
      const url = `${path}?${query}`;
      const headers = world.signedHeaders({
        method: "GET",
        url,
        declaredTenantId: tenantId(as),
        signWith: as,
      });
      let req = request(world.app).get(url);
      for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
      return req;
    };
    // La comodidad sembrada ("seed-comodidad") la tienen las publicaciones de A y de B.
    for (const query of [
      "amenities=seed-comodidad",
      "bathrooms=1",
      "totalM2Min=1",
      "expensesMax=999999999",
    ]) {
      const res = await get(query, "a");
      expect(res.status, query).toBe(200);
      const ids = (res.body.data.items as Array<{ id: string }>).map((item) => item.id);
      expect(ids, query).not.toContain(world.seed.b.listingId);
      expect(res.text, query).not.toContain(world.seed.b.listingId);
      const own = await get(query, "b");
      const ownIds = (own.body.data.items as Array<{ id: string }>).map((item) => item.id);
      expect(ownIds, query).not.toContain(world.seed.a.listingId);
    }
    const map = await get("amenities=seed-comodidad", "a");
    expect(map.text).not.toContain(world.seed.b.listingId);
  });
});
