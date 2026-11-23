import { createHash, randomUUID } from "node:crypto";
import { PublicListingsPageDtoSchema, apiSuccessSchema } from "@smartprop/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  startPublicSiteWorld,
  type PublicSiteWorld,
  type TenantKey,
} from "../../test-utils/public-site-world.js";

const Page = apiSuccessSchema(PublicListingsPageDtoSchema);
// El reloj del arnes es 2026-11-11T12:00Z (09:00 en Cordoba, UTC-3): hoy = 2026-11-11, ventana = 2026-10-13..2026-11-11.
const CLOSED_DAY = "2026-11-09";
const OUT_OF_WINDOW_DAY = "2026-10-01";

/**
 * D41 · listado publico: orden `popular` (vistas del detalle de 30 dias: dias cerrados del resumen + dias abiertos en
 * vivo con el mismo SQL compartido) y destacadas SIEMPRE primero en todos los ordenes. Postgres real con RLS y dos
 * tenants: la popularidad nunca mezcla datos de otro tenant y no se expone al visitante.
 */
describe("D41 · orden popular y destacadas primero (GET /public/listings)", () => {
  let w: PublicSiteWorld;
  const ids: Record<"f1" | "f2" | "n1" | "n2" | "n3", string> = {
    f1: "",
    f2: "",
    n1: "",
    n2: "",
    n3: "",
  };
  const label = (slug: string): string => slug;

  beforeAll(async () => {
    w = await startPublicSiteWorld({ metricPartitions: { from: "2026-11-01", to: "2026-11-30" } });
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });

  const summaryDay = async (tenant: TenantKey, day: string): Promise<void> => {
    const start = new Date(`${day}T03:00:00Z`);
    await w.migrator.query(
      `INSERT INTO "MetricSummaryDay" ("tenantId","day","timezone","windowStart","windowEnd","events","searches","uniqueVisitors")
       VALUES ($1,$2,'America/Argentina/Cordoba',$3,$4,0,0,0) ON CONFLICT DO NOTHING`,
      [w.tenantId[tenant], day, start, new Date(start.getTime() + 86_400_000)],
    );
  };
  const closedViews = async (
    tenant: TenantKey,
    listingId: string,
    day: string,
    count: number,
  ): Promise<void> => {
    await summaryDay(tenant, day);
    await w.migrator.query(
      `INSERT INTO "MetricSummary" ("tenantId","day","eventType","pageType","entityId","count","uniqueVisitors","entries")
       VALUES ($1,$2,'property_view','listing',$3,$4,0,0)`,
      [w.tenantId[tenant], day, listingId, count],
    );
  };
  const liveViews = async (
    tenant: TenantKey,
    listingId: string,
    at: string,
    count: number,
  ): Promise<void> => {
    for (let i = 0; i < count; i++) {
      await w.migrator.query(
        `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","pageType","listingId","device","locale","country",
           "region","visitorDayHash","occurredAt")
         VALUES ($1,$2,($3::timestamptz AT TIME ZONE 'UTC')::date,'property_view','listing',$4,'mobile','es','AR','S',$5,$3::timestamptz)`,
        [
          randomUUID(),
          w.tenantId[tenant],
          at,
          listingId,
          createHash("sha256")
            .update(`visitante-${String(i)}-${listingId}`)
            .digest("hex"),
        ],
      );
    }
  };

  beforeEach(async () => {
    await w.reset();
    // La siembra deja una publicada por tenant: este escenario cuenta solo las suyas.
    await w.migrator.query(`UPDATE "Listing" SET "status" = 'paused' WHERE "status" = 'published'`);
    const add = async (
      slug: string,
      featured: boolean,
      amount: number,
      publishedAt: string,
      tenant: TenantKey = "a",
    ): Promise<string> =>
      (
        await w.addListing(tenant, {
          featured,
          price: { amount, currency: "USD" },
          publishedAt,
          translations: [{ locale: "es", slug, title: `Casa ${slug}` }],
        })
      ).listingId;
    ids.f1 = await add("f1", true, 300, "2026-10-01T12:00:00Z");
    ids.f2 = await add("f2", true, 100, "2026-10-20T12:00:00Z");
    ids.n1 = await add("n1", false, 500, "2026-10-05T12:00:00Z");
    ids.n2 = await add("n2", false, 200, "2026-10-10T12:00:00Z");
    ids.n3 = await add("n3", false, 400, "2026-11-05T12:00:00Z");
    // Vistas de los ultimos 30 dias: n1 = 4 (resumidas el 9/11) + 3 (en vivo hoy) = 7; n2 = 2 (+50 fuera de la ventana);
    // f2 = 3 en vivo; f1 y n3 = 0.
    await closedViews("a", ids.n1, CLOSED_DAY, 4);
    await liveViews("a", ids.n1, "2026-11-11T11:00:00Z", 3);
    await closedViews("a", ids.n2, CLOSED_DAY, 2);
    await closedViews("a", ids.n2, OUT_OF_WINDOW_DAY, 50);
    await liveViews("a", ids.f2, "2026-11-11T11:30:00Z", 3);
  });

  const slugs = async (query: string, tenant: TenantKey = "a"): Promise<string[]> => {
    const res = await w.get(`/api/v1/public/listings?${query}`, { tenant });
    expect(res.status, res.text).toBe(200);
    return Page.parse(res.body).data.items.map((item) => label(item.slug));
  };

  it("popular: las destacadas primero y, dentro de cada grupo, vistas de 30 dias (resumen + vivo) de mayor a menor", async () => {
    expect(await slugs("sort=popular")).toEqual(["f2", "f1", "n1", "n2", "n3"]);
  });

  it("popular: la ventana son 30 dias; las vistas fuera de ella (50 de n2) no cuentan", async () => {
    const order = await slugs("sort=popular&featured=false");
    expect(order).toEqual(["n1", "n2", "n3"]);
  });

  it("popular: desempate por mas reciente (dos sin vistas salen por fecha de publicacion)", async () => {
    // f1 (0 vistas, publicada el 1/10) y f2 (3 vistas): ya cubierto; aca n3 (11/5) y otra sin vistas mas vieja.
    const extra = (
      await w.addListing("a", {
        translations: [{ locale: "es", slug: "n4", title: "Casa n4" }],
        publishedAt: "2026-10-02T12:00:00Z",
      })
    ).listingId;
    expect(extra).toBeTruthy();
    expect(await slugs("sort=popular&featured=false")).toEqual(["n1", "n2", "n3", "n4"]);
  });

  it("orden por precio SIN moneda: destacadas primero, luego USD y despues ARS (sin convertir), monto dentro del grupo, ocultos al final", async () => {
    await w.migrator.query(
      `UPDATE "Listing" SET "priceCurrency" = 'ARS', "priceAmount" = $2 WHERE "id" = $1`,
      [ids.f1, 50],
    );
    await w.migrator.query(
      `UPDATE "Listing" SET "priceCurrency" = 'ARS', "priceAmount" = $2 WHERE "id" = $1`,
      [ids.n1, 10],
    );
    await w.addListing("a", {
      translations: [{ locale: "es", slug: "n5", title: "Casa n5" }],
      price: { amount: 450, currency: "USD" },
      publishedAt: "2026-10-03T12:00:00Z",
    });
    await w.migrator.query(`UPDATE "Listing" SET "priceVisible" = false WHERE "id" = $1`, [ids.n2]);
    // El ARS de monto menor (50) NO le gana al USD: se agrupa por moneda.
    expect(await slugs("sort=price_asc")).toEqual(["f2", "f1", "n3", "n5", "n1", "n2"]);
    expect(await slugs("sort=price_desc")).toEqual(["f2", "f1", "n5", "n3", "n1", "n2"]);
    // Con moneda elegida, solo esa (sin los ocultos, como hoy).
    expect(await slugs("sort=price_asc&currency=ARS")).toEqual(["f1", "n1"]);
    expect(await slugs("sort=price_desc&currency=USD")).toEqual(["f2", "n5", "n3"]);
    // Un destacado con precio oculto va al final de las destacadas, no en el medio por su monto.
    await w.migrator.query(`UPDATE "Listing" SET "priceVisible" = false WHERE "id" = $1`, [ids.f2]);
    expect(await slugs("sort=price_asc")).toEqual(["f1", "f2", "n3", "n5", "n1", "n2"]);
    // Cambiar el monto de un oculto no mueve su posicion (no se puede deducir por biseccion).
    await w.migrator.query(`UPDATE "Listing" SET "priceAmount" = 1 WHERE "id" = $1`, [ids.n2]);
    expect(await slugs("sort=price_asc")).toEqual(["f1", "f2", "n3", "n5", "n1", "n2"]);
    // Paginacion estable del orden por precio sin moneda.
    const pages = [
      ...(await slugs("sort=price_asc&pageSize=4&page=1")),
      ...(await slugs("sort=price_asc&pageSize=4&page=2")),
    ];
    expect(pages).toEqual(["f1", "f2", "n3", "n5", "n1", "n2"]);
    // El filtro de precio sigue exigiendo moneda (422).
    const filter = await w.get("/api/v1/public/listings?priceMin=100", { tenant: "a" });
    expect(filter.status).toBe(422);
  });

  it("popular no exige moneda ni cambia la regla de precio oculto", async () => {
    expect(await slugs("sort=popular")).toHaveLength(5);
    // Una publicacion con precio oculto no entra a ordenes por precio (ni siquiera a `currency`)...
    await w.migrator.query(`UPDATE "Listing" SET "priceVisible" = false WHERE "id" = $1`, [ids.n2]);
    expect(await slugs("sort=price_asc&currency=USD")).toEqual(["f2", "f1", "n3", "n1"]);
    // ...pero SI participa de `popular` (no expone el monto: solo se ordena por vistas).
    expect(await slugs("sort=popular")).toEqual(["f2", "f1", "n1", "n2", "n3"]);
  });

  it("las destacadas van primero en TODOS los ordenes y el orden elegido rige dentro de cada grupo", async () => {
    expect(await slugs("sort=recent")).toEqual(["f2", "f1", "n3", "n2", "n1"]);
    expect(await slugs("sort=price_asc&currency=USD")).toEqual(["f2", "f1", "n2", "n3", "n1"]);
    expect(await slugs("sort=price_desc&currency=USD")).toEqual(["f1", "f2", "n1", "n3", "n2"]);
    expect(await slugs("sort=popular")).toEqual(["f2", "f1", "n1", "n2", "n3"]);
  });

  it("paginacion estable: dos paginas de popular no repiten ni pierden publicaciones", async () => {
    const first = await slugs("sort=popular&pageSize=2&page=1");
    const second = await slugs("sort=popular&pageSize=2&page=2");
    const third = await slugs("sort=popular&pageSize=2&page=3");
    expect([...first, ...second, ...third]).toEqual(["f2", "f1", "n1", "n2", "n3"]);
  });

  it("el dia en vivo cuenta apenas llega el evento y al resumirse el dia el orden no cambia (paridad)", async () => {
    // Hoy n3 recibe 10 vistas en vivo: pasa a ser la mas popular de las no destacadas.
    await liveViews("a", ids.n3, "2026-11-11T11:45:00Z", 10);
    expect(await slugs("sort=popular&featured=false")).toEqual(["n3", "n1", "n2"]);
    // Al resumirse el dia (el marcador y las filas pasan al resumen), el resultado es el mismo.
    await w.migrator.query(`DELETE FROM "MetricEvent" WHERE "listingId" = $1`, [ids.n3]);
    await closedViews("a", ids.n3, "2026-11-11", 10);
    expect(await slugs("sort=popular&featured=false")).toEqual(["n3", "n1", "n2"]);
  });

  it("los filtros del listado se combinan con popular y el total no cuenta de mas", async () => {
    const res = await w.get("/api/v1/public/listings?sort=popular&currency=USD&priceMax=250", {
      tenant: "a",
    });
    expect(res.status, res.text).toBe(200);
    const page = Page.parse(res.body).data;
    expect(page.items.map((i) => i.slug)).toEqual(["f2", "n2"]);
    expect(page.total).toBe(2);
  });

  it("aislamiento: las vistas de otro tenant no cambian el orden y el DTO no expone la popularidad", async () => {
    // B tiene una publicacion con muchisimas vistas; A no ve su orden alterado ni nada de B.
    const b = (
      await w.addListing("b", {
        translations: [{ locale: "es", slug: "ajena", title: "Casa ajena" }],
      })
    ).listingId;
    await closedViews("b", b, CLOSED_DAY, 9_999);
    await liveViews("b", b, "2026-11-11T11:00:00Z", 5);
    // Un id de publicacion de A con vistas "de B" (intento de contaminar): una fila de resumen de B apuntando a una de A.
    await closedViews("b", ids.n3, "2026-11-10", 7_777);
    expect(await slugs("sort=popular")).toEqual(["f2", "f1", "n1", "n2", "n3"]);
    expect(await slugs("sort=popular", "b")).toEqual(["ajena"]);
    const res = await w.get("/api/v1/public/listings?sort=popular", { tenant: "a" });
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/visits30d|popularity|viewCount|"views"/);
  });
});
