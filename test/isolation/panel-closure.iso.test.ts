import { ListingListItemDtoSchema } from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { startIsolationWorld, type TenantKey } from "../../test-utils/isolation-world.js";

/**
 * Aislamiento del cierre de la API del panel (M5-05/M6-05, SEC-01): `leadCount` y `visits30d` del listado de
 * publicaciones salen de agregaciones con `tenantId` (y RLS): los leads y las visitas de B no suman en A, aunque B tenga
 * muchos mas. Las rutas nuevas (`/session`, `/users/lookup`, `/utm-links`) estan en `cases/panel-closure-cases.ts`.
 * El reloj de la suite esta en 2026-11-11 (hora de Cordoba): la ventana de 30 dias empieza el 2026-10-13.
 */
const world = await startIsolationWorld();
afterAll(async () => {
  await world.stop();
});
beforeEach(async () => {
  await world.reset();
});

const tenantId = (key: TenantKey): string => world.seed[key].id;

async function addViews(key: TenantKey, listingId: string, day: string, count: number) {
  await world.migrator.query(
    `INSERT INTO "MetricSummary" ("tenantId","day","eventType","pageType","entityId","device","count","uniqueVisitors","entries")
     VALUES ($1,$2::date,'property_view','property_detail',$3,'desktop',$4,1,0)`,
    [tenantId(key), day, listingId, count],
  );
  // Un dia con resumen tiene su marcador (el cron escribe filas y marcador juntos): sin el, el dia se calcularia en vivo.
  await world.migrator.query(
    `INSERT INTO "MetricSummaryDay" ("tenantId","day","timezone","windowStart","windowEnd","events","searches","uniqueVisitors")
     VALUES ($1,$2::date,'America/Argentina/Cordoba',$2::date,$2::date + 1,1,0,1) ON CONFLICT DO NOTHING`,
    [tenantId(key), day],
  );
}

async function addLeads(key: TenantKey, listingId: string, n: number) {
  for (let i = 0; i < n; i += 1) {
    const { rows } = await world.migrator.query<{ id: string }>(
      `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,$2,$3) RETURNING "id"`,
      [
        tenantId(key),
        `Contacto ${String(i)}`,
        `iso-lead-${key}-${String(i)}-${Date.now()}@example.com`,
      ],
    );
    await world.migrator.query(
      `INSERT INTO "Lead" ("tenantId","contactId","listingId","source","channel","locale") VALUES ($1,$2,$3,'form','direct','es')`,
      [tenantId(key), rows[0]!.id, listingId],
    );
  }
}

async function listingsAs(key: TenantKey) {
  const res = await request(world.app)
    .get("/api/v1/listings")
    .set("Authorization", `Bearer ${world.panelToken(key, "owner")}`);
  expect(res.status).toBe(200);
  const items = (res.body.data.items as unknown[]).map((item) =>
    ListingListItemDtoSchema.parse(item),
  );
  return { items, text: res.text as string };
}

describe("aislamiento · leadCount y visits30d del listado de publicaciones (M5-05/M6-05)", () => {
  it("SEC-01: los leads y las visitas de B no suman en A (ni al reves)", async () => {
    const listingA = world.seed.a.listingId;
    const listingB = world.seed.b.listingId;
    const seededA = Number(
      (
        await world.migrator.query<{ n: string }>(
          `SELECT count(*) AS n FROM "Lead" WHERE "tenantId" = $1 AND "listingId" = $2`,
          [tenantId("a"), listingA],
        )
      ).rows[0]!.n,
    );
    // A: 2 leads mas y 5 + 3 visitas dentro de la ventana, 40 fuera. B: muchos mas de cada cosa.
    await addLeads("a", listingA, 2);
    await addViews("a", listingA, "2026-11-05", 5);
    await addViews("a", listingA, "2026-11-10", 3);
    await addViews("a", listingA, "2026-09-01", 40);
    await addLeads("b", listingB, 7);
    await addViews("b", listingB, "2026-11-05", 500);

    const a = await listingsAs("a");
    expect(a.items.map((item) => item.id)).toEqual([listingA]);
    expect(a.items[0]!.leadCount).toBe(seededA + 2);
    expect(a.items[0]!.visits30d).toBe(8);
    expect(a.text).not.toContain(listingB);

    const b = await listingsAs("b");
    expect(b.items.map((item) => item.id)).toEqual([listingB]);
    expect(b.items[0]!.visits30d).toBe(500);
    expect(b.items[0]!.leadCount).toBeGreaterThanOrEqual(7);
    expect(b.text).not.toContain(listingA);
  });

  it("un tenant sin dias resumidos ve visits30d en vivo del crudo (nunca el de B), y el de al lado no lo cambia", async () => {
    await world.migrator.query(`DELETE FROM "MetricSummaryDay" WHERE "tenantId" = $1`, [
      tenantId("a"),
    ]);
    await addViews("b", world.seed.b.listingId, "2026-11-05", 9);
    const a = await listingsAs("a");
    expect(a.items[0]!.visits30d).toBe(0);
    expect(typeof a.items[0]!.leadCount).toBe("number");
    expect((await listingsAs("b")).items[0]!.visits30d).toBe(9);
  });
});
