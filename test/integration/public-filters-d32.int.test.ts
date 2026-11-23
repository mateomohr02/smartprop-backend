import {
  PublicListingDetailDtoSchema,
  PublicListingsPageDtoSchema,
  PublicMapDtoSchema,
  apiSuccessSchema,
  parseListingFilters,
  toPublicListingsQuery,
} from "@smartprop/shared";
import type request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  startPublicSiteWorld,
  type ListingSpec,
  type PublicSiteWorld,
  type TenantKey,
} from "../../test-utils/public-site-world.js";

const Page = apiSuccessSchema(PublicListingsPageDtoSchema);
const Detail = apiSuccessSchema(PublicListingDetailDtoSchema);
const MapOf = apiSuccessSchema(PublicMapDtoSchema);
const BASE = "/api/v1/public";

/**
 * D32 · filtros del listado y del mapa publicos: comodidades (se exigen TODAS), banos y superficie minimos, expensas
 * maximas y "con financiacion". Postgres real con RLS (rol `app`), dos tenants. `priceVisible` no cambia, los filtros nunca
 * cruzan de tenant y los DTO de tarjeta y detalle traen expensas y financiacion.
 */
describe("D32 · filtros publicos por caracteristicas, comodidades, expensas y financiacion", () => {
  let w: PublicSiteWorld;
  let pileta: string;
  let cochera: string;

  beforeAll(async () => {
    w = await startPublicSiteWorld();
  }, 240_000);
  beforeEach(async () => {
    await w.reset();
    // La siembra del mundo deja una publicacion por tenant: estas pruebas cuentan solo las suyas.
    await w.migrator.query(`UPDATE "Listing" SET "status" = 'paused' WHERE "status" = 'published'`);
    pileta = await w.addCatalog("Amenity", "pileta", "Pileta");
    cochera = await w.addCatalog("Amenity", "cochera", "Cochera");
    await w.addCatalog("Amenity", "parrilla", "Parrilla");
  });
  afterAll(async () => {
    await w?.close();
  });

  const url = (path: string, query: Record<string, string> = {}): string => {
    const qs = new URLSearchParams(query).toString();
    return `${BASE}${path}${qs ? `?${qs}` : ""}`;
  };
  const slugsOf = (res: request.Response): string[] =>
    Page.parse(res.body)
      .data.items.map((item) => item.slug)
      .sort();
  const list = (query: Record<string, string>, tenant: TenantKey = "a") =>
    w.get(url("/listings", query), { tenant });
  const mapIds = async (query: Record<string, string>, tenant: TenantKey = "a") =>
    MapOf.parse((await w.get(url("/listings/map", query), { tenant }).expect(200)).body)
      .data.points.map((p) => p.slug)
      .sort();
  const es = (slug: string) => [{ locale: "es" as const, slug, title: `Casa ${slug}` }];

  /** Tres publicadas y una pausada en A, mas una de B con TODO cumplido. */
  async function seed(): Promise<void> {
    const full: ListingSpec = {
      translations: es("completa"),
      amenityIds: [pileta, cochera],
      expensesAmountArs: 50_000_00,
      financing: { available: true, detail: "Anticipo 30% y 24 cuotas" },
      property: { bathrooms: 2, totalM2: 200 },
    };
    await w.addListing("a", full);
    await w.addListing("a", {
      translations: es("media"),
      amenityIds: [pileta],
      expensesAmountArs: 200_000_00,
      price: { amount: 9_000_000, currency: "USD", visible: false },
      property: { bathrooms: 1, totalM2: 80 },
    });
    await w.addListing("a", { translations: es("pelada"), property: { bathrooms: null } });
    await w.addListing("a", { ...full, translations: es("pausada"), state: "paused" });
    await w.addListing("b", {
      ...full,
      translations: es("ajena"),
      expensesAmountArs: 1_000_00,
    });
  }

  describe("GET /public/listings", () => {
    it("sin filtros nuevos todo sigue igual (sin la pausada ni la de B)", async () => {
      await seed();
      expect(slugsOf(await list({}).expect(200))).toEqual(["completa", "media", "pelada"]);
    });

    it("comodidades: se exigen TODAS (no basta con alguna)", async () => {
      await seed();
      expect(slugsOf(await list({ amenities: "pileta" }).expect(200))).toEqual([
        "completa",
        "media",
      ]);
      expect(slugsOf(await list({ amenities: "pileta,cochera" }).expect(200))).toEqual([
        "completa",
      ]);
      expect(slugsOf(await list({ amenities: "cochera,pileta" }).expect(200))).toEqual([
        "completa",
      ]);
      // Una comodidad que ninguna tiene (o que no existe en el catalogo): 0 resultados, no un error.
      expect(slugsOf(await list({ amenities: "pileta,parrilla" }).expect(200))).toEqual([]);
      expect(slugsOf(await list({ amenities: "no-existe" }).expect(200))).toEqual([]);
    });

    it("comodidades invalidas: 422 (repetidas, de mas de 10, con formato roto)", async () => {
      await seed();
      await list({ amenities: "pileta,pileta" }).expect(422);
      await list({ amenities: "Pi leta" }).expect(422);
      await list({
        amenities: Array.from({ length: 11 }, (_, i) => `c${String(i)}`).join(","),
      }).expect(422);
    });

    it("banos y superficie total son MINIMOS; un inmueble sin dato no cumple", async () => {
      await seed();
      expect(slugsOf(await list({ bathrooms: "1" }).expect(200))).toEqual(["completa", "media"]);
      expect(slugsOf(await list({ bathrooms: "2" }).expect(200))).toEqual(["completa"]);
      expect(slugsOf(await list({ totalM2Min: "100" }).expect(200))).toEqual(["completa"]);
      expect(slugsOf(await list({ totalM2Min: "80" }).expect(200))).toEqual(["completa", "media"]);
    });

    it("expensas es un MAXIMO en la unidad minima del contrato; sin expensas cargadas no cumple", async () => {
      await seed();
      expect(slugsOf(await list({ expensesMax: "50000000" }).expect(200))).toEqual([
        "completa",
        "media",
      ]);
      expect(slugsOf(await list({ expensesMax: "5000000" }).expect(200))).toEqual(["completa"]);
      expect(slugsOf(await list({ expensesMax: "4999999" }).expect(200))).toEqual([]);
      expect(slugsOf(await list({ expensesMax: "0" }).expect(200))).toEqual([]);
    });

    it("con financiacion: solo las que la tienen; `false` no es un valor valido", async () => {
      await seed();
      expect(slugsOf(await list({ financing: "true" }).expect(200))).toEqual(["completa"]);
      await list({ financing: "false" }).expect(422);
    });

    it("los filtros se combinan con Y y con el resto (operacion, paginacion y total)", async () => {
      await seed();
      const res = await list({
        amenities: "pileta",
        bathrooms: "1",
        expensesMax: "50000000",
        financing: "true",
        pageSize: "1",
      }).expect(200);
      const data = Page.parse(res.body).data;
      expect(data.total).toBe(1);
      expect(data.items[0]!.slug).toBe("completa");
      expect(slugsOf(await list({ amenities: "pileta", operation: "rent" }).expect(200))).toEqual(
        [],
      );
    });

    it("la query armada por el sitio desde la URL (parametros en espanol) funciona de punta a punta", async () => {
      await seed();
      const filters = parseListingFilters(
        "comodidades=cochera,pileta&banos=2&sup=150&expensas=60000&financiacion=si",
      );
      const query = toPublicListingsQuery(filters, { locale: "es" });
      expect(query.expensesMax).toBe("6000000");
      expect(slugsOf(await list(query).expect(200))).toEqual(["completa"]);
    });

    it("la regla de priceVisible no cambia: el filtro por expensas no revela ni usa el precio oculto", async () => {
      await seed();
      const res = await list({ amenities: "pileta" }).expect(200);
      const media = Page.parse(res.body).data.items.find((i) => i.slug === "media")!;
      expect(media.price).toEqual({ visible: false });
      expect(JSON.stringify(res.body)).not.toContain("9000000");
      // Precio por moneda sigue excluyendo la publicacion con precio oculto, con o sin los filtros nuevos.
      expect(
        slugsOf(await list({ currency: "USD", priceMin: "0", amenities: "pileta" }).expect(200)),
      ).toEqual(["completa"]);
    });

    it("la tarjeta trae expensas (aunque el precio este oculto) y financiacion, sin el texto del detalle", async () => {
      await seed();
      const items = Page.parse((await list({}).expect(200)).body).data.items;
      const bySlug = Object.fromEntries(items.map((i) => [i.slug, i]));
      expect(bySlug.completa).toMatchObject({
        expensesAmountArs: 5_000_000,
        financingAvailable: true,
      });
      expect(bySlug.media).toMatchObject({
        price: { visible: false },
        expensesAmountArs: 20_000_000,
        financingAvailable: false,
      });
      expect(bySlug.pelada).toMatchObject({ expensesAmountArs: null, financingAvailable: false });
      expect(JSON.stringify(items)).not.toContain("Anticipo 30%");
    });
  });

  describe("GET /public/listings/map", () => {
    it("aplica los mismos filtros que el listado", async () => {
      await seed();
      expect(await mapIds({ amenities: "pileta,cochera" })).toEqual(["completa"]);
      expect(await mapIds({ bathrooms: "2", totalM2Min: "150" })).toEqual(["completa"]);
      expect(await mapIds({ expensesMax: "50000000" })).toEqual(["completa", "media"]);
      expect(await mapIds({ financing: "true" })).toEqual(["completa"]);
      expect(await mapIds({ amenities: "pileta,parrilla" })).toEqual([]);
    });
  });

  describe("GET /public/listings/:locale/:slug", () => {
    it("el detalle trae financingAvailable y financingDetail (texto plano); sin financiacion, null", async () => {
      await seed();
      const withFinancing = Detail.parse(
        (await w.get(url("/listings/es/completa")).expect(200)).body,
      ).data;
      expect(withFinancing).toMatchObject({
        financingAvailable: true,
        financingDetail: "Anticipo 30% y 24 cuotas",
        expensesAmountArs: 5_000_000,
      });
      const without = Detail.parse((await w.get(url("/listings/es/media")).expect(200)).body).data;
      expect(without).toMatchObject({ financingAvailable: false, financingDetail: null });
    });
  });

  describe("aislamiento entre tenants", () => {
    it("los filtros de A nunca devuelven publicaciones de B, aunque B cumpla todo y A nada", async () => {
      await seed();
      // Solo la de B tiene expensas <= 1.000,00 ARS: A no puede verla.
      expect(slugsOf(await list({ expensesMax: "100000" }).expect(200))).toEqual([]);
      expect(slugsOf(await list({ expensesMax: "100000" }, "b").expect(200))).toEqual(["ajena"]);
      expect(await mapIds({ expensesMax: "100000" })).toEqual([]);
      // Las comodidades de B (mismo catalogo global) no cuentan para A.
      expect(
        slugsOf(await list({ amenities: "pileta,cochera", financing: "true" }).expect(200)),
      ).toEqual(["completa"]);
      expect(
        slugsOf(await list({ amenities: "pileta,cochera", financing: "true" }, "b").expect(200)),
      ).toEqual(["ajena"]);
    });

    it("un tenantId en la query no cambia el tenant del filtro", async () => {
      await seed();
      const res = await list({ expensesMax: "100000", tenantId: w.tenantId.b }).expect(200);
      expect(slugsOf(res)).toEqual([]);
    });
  });
});
