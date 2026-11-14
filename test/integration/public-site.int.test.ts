import {
  ApiErrorResponseSchema,
  PUBLIC_RESOURCE_TAGS,
  PublicGoneResponseSchema,
  PublicListingDetailDtoSchema,
  PublicListingsPageDtoSchema,
  PublicLocationsDtoSchema,
  PublicMapDtoSchema,
  PublicNotFoundResponseSchema,
  PublicSiteDtoSchema,
  SitemapDtoSchema,
  apiSuccessSchema,
  parseListingFilters,
  toPublicListingsQuery,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { distanceMeters } from "../../src/modules/public-site/location-privacy.js";
import {
  startPublicSiteWorld,
  type ListingSpec,
  type PublicSiteWorld,
  type TenantKey,
} from "../../test-utils/public-site-world.js";

const Site = apiSuccessSchema(PublicSiteDtoSchema);
const Page = apiSuccessSchema(PublicListingsPageDtoSchema);
const Detail = apiSuccessSchema(PublicListingDetailDtoSchema);
const MapOf = apiSuccessSchema(PublicMapDtoSchema);
const Locations = apiSuccessSchema(PublicLocationsDtoSchema);
const Sitemap = apiSuccessSchema(SitemapDtoSchema);

const BASE = "/api/v1/public";
const REAL = { lat: -32.0312, lng: -60.3105 };
/** El numero exacto, no como prefijo de otro (el centro desplazado puede empezar igual: -32.03124). */
const exactNumber = (n: number): RegExp =>
  new RegExp(String.raw`${String(n).replace(".", String.raw`\.`)}(?!\d)`);

/**
 * Rutas publicas de lectura del sitio (M4-02): `/public/site|listings|listings/map|listings/:locale/:slug|
 * locations|sitemap`. Postgres real con RLS (rol `app`), dos tenants (A: es+pt; B: es), pedidos firmados con
 * HMAC. Cubre FUN-05 (404 pausada / 410 cerrada, API), FUN-07 (idiomas con traduccion aprobada, API) y las
 * reglas de privacidad del contrato (ubicacion aproximada, precio oculto, sin agente ni ids internos).
 * Los casos SEC-01/02 de cada ruta estan en `test/isolation/cases/public-cases.ts`.
 */
describe("modulo public-site: rutas publicas del sitio (M4-02)", () => {
  let w: PublicSiteWorld;
  beforeAll(async () => {
    w = await startPublicSiteWorld();
  }, 240_000);
  beforeEach(async () => {
    await w.reset();
  });
  afterAll(async () => {
    await w?.close();
  });

  const tags = (res: request.Response): string => String(res.headers["x-cache-tags"] ?? "");
  const page = (res: request.Response) => Page.parse(res.body).data;
  const slugsOf = (res: request.Response): string[] => page(res).items.map((item) => item.slug);
  const url = (path: string, query: Record<string, string> = {}): string => {
    const qs = new URLSearchParams(query).toString();
    return `${BASE}${path}${qs ? `?${qs}` : ""}`;
  };
  const list = (query: Record<string, string> = {}, tenant: TenantKey = "a") =>
    w.get(url("/listings", query), { tenant });
  const slug = (n: string) => `casa-${n}`;
  const es = (s: string, title = `Casa ${s}`) => ({ locale: "es" as const, slug: s, title });

  describe("GET /public/site", () => {
    it("devuelve la config publicada de A con el contrato y sin datos internos", async () => {
      const res = await w.get(url("/site")).expect(200);
      const site = Site.parse(res.body).data;
      expect(site.canonicalHost).toBe(w.h.seed.a.domain);
      expect(site.brand.name).toBe(w.h.seed.a.brandName);
      expect(site.version).toBe(1);
      expect(site.locales).toEqual({ default: "es", enabled: ["es", "pt"] });
      expect(site.capabilities.blog).toBe(true);
      // Lista blanca: ni el tenant, ni el borrador, ni claves, ni plan.
      const text = JSON.stringify(res.body);
      for (const forbidden of [
        w.tenantId.a,
        "draftConfig",
        "siteApiKey",
        "revalidateSecret",
        "features",
      ]) {
        expect(text).not.toContain(forbidden);
      }
      expect(text).not.toContain(w.h.seed.b.brandName);
      expect(tags(res)).toBe(PUBLIC_RESOURCE_TAGS.site(w.tenantId.a).join(","));
      expect(res.headers["cache-control"]).toBe("private, no-store");
    });

    it("sin la feature i18n solo se sirve el idioma principal; sin blog, el sitio no lo anuncia", async () => {
      w.setFeatures([]);
      const site = Site.parse((await w.get(url("/site")).expect(200)).body).data;
      expect(site.locales).toEqual({ default: "es", enabled: ["es"] });
      expect(site.capabilities.blog).toBe(false);
    });

    it("sirve lo PUBLICADO: el borrador del tenant no sale", async () => {
      await w.migrator.query(
        `UPDATE "TenantSite" SET "draftConfig" = jsonb_set("publishedConfig", '{brand,name}', '"Borrador secreto"') WHERE "tenantId" = $1`,
        [w.tenantId.a],
      );
      const res = await w.get(url("/site")).expect(200);
      expect(JSON.stringify(res.body)).not.toContain("Borrador secreto");
    });

    it("404 si el tenant no tiene dominio propio (RT-18) o nunca publico (igual que un recurso ausente)", async () => {
      await w.setTenant("a", { domain: null });
      const noDomain = await w.get(url("/site")).expect(404);
      expect(PublicNotFoundResponseSchema.parse(noDomain.body).code).toBe("NOT_FOUND");
      await w.reset();
      await w.setPublishedConfig("a", null);
      for (const path of ["/site", "/listings", "/listings/map", "/locations", "/sitemap"]) {
        await w.get(url(path)).expect(404);
      }
      await w.get(url("/listings/es/casa-con-pileta")).expect(404);
    });

    it("una config guardada invalida es un 500 generico: no devuelve el contenido ni el detalle", async () => {
      await w.setPublishedConfig("a", { schemaVersion: 1, secreto: "no-salir" });
      const res = await w.get(url("/site")).expect(500);
      expect(JSON.stringify(res.body)).not.toContain("no-salir");
      expect(ApiErrorResponseSchema.parse(res.body).status).toBe("error");
    });

    it("503 con Retry-After si el sitio esta suspendido (validateTenant, L11)", async () => {
      await w.setTenant("a", { status: "site_suspended" });
      const res = await w.get(url("/site")).expect(503);
      expect(res.headers["retry-after"]).toBeDefined();
    });
  });

  describe("GET /public/listings", () => {
    it("lista las publicadas de A con el contrato; sin agente, ids internos ni ubicacion", async () => {
      const res = await list().expect(200);
      const data = page(res);
      expect(data.total).toBe(1);
      expect(data.items[0]?.slug).toBe(w.h.seed.a.translationSlug);
      // `cloudinaryId` lleva por contrato la carpeta del tenant y del inmueble (la URL de la imagen ya es publica).
      const text = JSON.stringify(res.body).replace(/"cloudinaryId":"[^"]*"/g, "");
      for (const forbidden of [
        "agentId",
        "tenantId",
        "propertyId",
        "address",
        "lat",
        "lng",
        "showExactLocation",
        w.h.seed.a.agentId,
        w.h.seed.a.propertyId,
        w.h.seed.b.listingId,
        w.h.seed.b.brandName,
      ]) {
        expect(text, forbidden).not.toContain(forbidden);
      }
      expect(tags(res)).toBe(`tenant:${w.tenantId.a}:listings`);
    });

    it("solo publicadas: borrador, pausada y cerrada no aparecen", async () => {
      await w.addListing("a", { state: "draft", translations: [es(slug("draft"))] });
      await w.addListing("a", { state: "paused", translations: [es(slug("paused"))] });
      await w.addListing("a", { state: "closed", translations: [es(slug("closed"))] });
      await w.addListing("a", { state: "published", translations: [es(slug("live"))] });
      expect((await slugsOf(await list().expect(200))).sort()).toEqual(
        [slug("live"), w.h.seed.a.translationSlug].sort(),
      );
    });

    it("pagina: pageSize, page, total y totalPages; mas recientes primero", async () => {
      for (const [i, n] of ["uno", "dos", "tres", "cuatro"].entries()) {
        await w.addListing("a", {
          translations: [es(slug(n))],
          publishedAt: `2099-01-0${String(i + 1)}T10:00:00Z`,
        });
      }
      const first = page(await list({ pageSize: "2" }).expect(200));
      expect(first).toMatchObject({ page: 1, pageSize: 2, total: 5, totalPages: 3 });
      expect(first.items.map((item) => item.slug)).toEqual([slug("cuatro"), slug("tres")]);
      const third = page(await list({ pageSize: "2", page: "3" }).expect(200));
      expect(third.items).toHaveLength(1);
      expect(page(await list({ pageSize: "2", page: "9" }).expect(200)).items).toEqual([]);
    });

    it("filtra por operacion, tipo, ambientes, dormitorios y destacadas", async () => {
      const house = await w.addCatalog("PropertyType", "casa", "Casa");
      const apt = await w.addCatalog("PropertyType", "departamento", "Departamento");
      await w.addListing("a", {
        operation: "rent",
        translations: [es(slug("alq"))],
        property: { propertyTypeId: apt, rooms: 3, bedrooms: 2 },
      });
      await w.addListing("a", {
        translations: [es(slug("destacada"))],
        featured: true,
        property: { propertyTypeId: house, rooms: 5, bedrooms: 4 },
      });
      expect(slugsOf(await list({ operation: "rent" }).expect(200))).toEqual([slug("alq")]);
      expect(slugsOf(await list({ propertyType: "departamento" }).expect(200))).toEqual([
        slug("alq"),
      ]);
      expect(slugsOf(await list({ rooms: "4" }).expect(200))).toEqual([slug("destacada")]);
      expect(slugsOf(await list({ bedrooms: "4" }).expect(200))).toEqual([slug("destacada")]);
      expect(slugsOf(await list({ bedrooms: "2" }).expect(200)).sort()).toEqual(
        [slug("alq"), w.h.seed.a.translationSlug, slug("destacada")].sort(),
      );
      expect(slugsOf(await list({ featured: "true" }).expect(200))).toEqual([slug("destacada")]);
    });

    it("filtra por localidad (slug publico) y barrio; un slug desconocido da 0 resultados, no un error", async () => {
      const crespo = await w.addLocality({ slug: "crespo", name: "Crespo" });
      const diamante = await w.addLocality({ slug: "diamante", name: "Diamante" });
      const centro = await w.addNeighborhood({
        localityId: crespo,
        slug: "centro",
        name: "Centro",
      });
      await w.addListing("a", {
        translations: [es(slug("c1"))],
        property: { localityId: crespo, neighborhoodId: centro },
      });
      await w.addListing("a", {
        translations: [es(slug("c2"))],
        property: { localityId: crespo },
      });
      await w.addListing("a", {
        translations: [es(slug("d1"))],
        property: { localityId: diamante },
      });
      expect((await slugsOf(await list({ locality: "crespo" }).expect(200))).sort()).toEqual([
        slug("c1"),
        slug("c2"),
      ]);
      expect(
        slugsOf(await list({ locality: "crespo", neighborhood: "centro" }).expect(200)),
      ).toEqual([slug("c1")]);
      const none = page(await list({ locality: "no-existe" }).expect(200));
      expect(none).toMatchObject({ items: [], total: 0, totalPages: 0 });
    });

    it("el slug de localidad es unico por tenant: dos homonimas activas se distinguen", async () => {
      const a = await w.addLocality({
        slug: "san-jose",
        name: "San Jose",
        departmentSlug: "colon",
        provinceSlug: "entre-rios",
      });
      const b = await w.addLocality({
        slug: "san-jose",
        name: "San Jose",
        departmentSlug: "uruguay",
        provinceSlug: "entre-rios",
      });
      await w.addListing("a", { translations: [es(slug("sj1"))], property: { localityId: a } });
      await w.addListing("a", { translations: [es(slug("sj2"))], property: { localityId: b } });
      const all = page(await list().expect(200));
      const slugs = all.items
        .map((item) => item.location.locality?.slug)
        .filter((s): s is string => Boolean(s));
      expect(new Set(slugs).size).toBe(2);
      expect(slugs).not.toContain("san-jose");
      for (const item of all.items.filter((i) => i.location.locality)) {
        const filtered = await list({ locality: item.location.locality!.slug }).expect(200);
        expect(slugsOf(filtered)).toEqual([item.slug]);
      }
      // El filtro por el slug ambiguo del catalogo ya no resuelve a ninguna.
      expect(page(await list({ locality: "san-jose" }).expect(200)).total).toBe(0);
    });

    it("el precio de la URL esta en unidades y la API lo recibe en unidad minima (toPublicListingsQuery)", async () => {
      await w.addListing("a", {
        price: { amount: 14_500_000, currency: "USD" },
        translations: [es(slug("p145"))],
      });
      await w.addListing("a", {
        price: { amount: 30_000_000, currency: "USD" },
        translations: [es(slug("p300"))],
      });
      const filters = parseListingFilters("moneda=usd&min=100000&max=200000");
      const query = toPublicListingsQuery(filters, { locale: "es" });
      expect(query.priceMin).toBe("10000000");
      const matched = page(await list(query).expect(200));
      // 145.000 USD entra (el sembrado base tambien vale 145.000); 300.000 no.
      expect(matched.items.map((i) => i.slug)).toContain(slug("p145"));
      expect(matched.items.map((i) => i.slug)).not.toContain(slug("p300"));
      expect(slugsOf(await list({ currency: "ARS" }).expect(200))).toEqual([]);
    });

    it("precio oculto: no participa de ningun filtro ni orden por precio y no envia monto ni moneda", async () => {
      await w.addListing("a", {
        price: { amount: 77_777_700, currency: "USD", visible: false },
        translations: [es(slug("oculta"))],
      });
      await w.addListing("a", {
        price: { amount: 5_000_000, currency: "USD" },
        translations: [es(slug("barata"))],
      });
      // Sin filtros de precio aparece, pero sin monto ni moneda.
      const all = page(await list().expect(200));
      const hidden = all.items.find((item) => item.slug === slug("oculta"));
      expect(hidden?.price).toEqual({ visible: false });
      expect(JSON.stringify(all)).not.toContain("77777700");
      // Biseccion: ningun rango (ni ancho ni exacto) ni orden la devuelve o la delata.
      const queries: Array<Record<string, string>> = [
        { currency: "USD" },
        { currency: "USD", priceMin: "77777700", priceMax: "77777700" },
        { currency: "USD", priceMin: "0", priceMax: "99999999999" },
        { currency: "USD", sort: "price_asc" },
        { currency: "USD", sort: "price_desc" },
      ];
      for (const query of queries) {
        const res = await list(query).expect(200);
        expect(slugsOf(res), JSON.stringify(query)).not.toContain(slug("oculta"));
      }
      const asc = slugsOf(await list({ currency: "USD", sort: "price_asc" }).expect(200));
      expect(asc.indexOf(slug("barata"))).toBeLessThan(asc.indexOf(w.h.seed.a.translationSlug));
      const desc = slugsOf(await list({ currency: "USD", sort: "price_desc" }).expect(200));
      expect(desc.indexOf(w.h.seed.a.translationSlug)).toBeLessThan(desc.indexOf(slug("barata")));
    });

    it("idiomas: solo traducciones aprobadas; el principal no necesita aprobacion; idioma no habilitado = vacio", async () => {
      await w.addListing("a", {
        translations: [
          es(slug("bi")),
          { locale: "pt", slug: "casa-bi", title: "Casa bi", status: "approved" },
        ],
      });
      await w.addListing("a", {
        translations: [
          es(slug("solo-es")),
          { locale: "pt", slug: "casa-borrador-pt", title: "Casa rascunho", status: "draft" },
        ],
      });
      const pt = page(await list({ locale: "pt" }).expect(200));
      expect(pt.items.map((i) => [i.locale, i.slug])).toEqual([["pt", "casa-bi"]]);
      // `en` no esta habilitado en A, y B solo tiene es.
      expect(page(await list({ locale: "en" }).expect(200)).items).toEqual([]);
      expect(page(await list({ locale: "pt" }, "b").expect(200)).items).toEqual([]);
      // Sin la feature i18n tampoco hay portugues.
      w.setFeatures([]);
      expect(page(await list({ locale: "pt" }).expect(200)).items).toEqual([]);
    });

    it("portada: primera imagen; el alt sale del idioma pedido con respaldo al principal", async () => {
      await w.addListing("a", {
        translations: [
          es(slug("fotos")),
          { locale: "pt", slug: "casa-fotos", title: "Casa fotos", status: "approved" },
        ],
        media: [
          { type: "video", position: 0 },
          { type: "image", position: 1, alt: { es: "Frente", pt: "Frente da casa" } },
          { type: "image", position: 2, alt: { es: "Patio" } },
        ],
      });
      const es_ = page(await list().expect(200)).items.find((i) => i.slug === slug("fotos"));
      expect(es_?.cover).toMatchObject({ type: "image", position: 1, alt: "Frente" });
      const pt = page(await list({ locale: "pt" }).expect(200)).items[0];
      expect(pt?.cover?.alt).toBe("Frente da casa");
      // Sin texto en pt para la segunda imagen: respaldo al principal en el detalle.
      const detail = Detail.parse(
        (await w.get(url("/listings/pt/casa-fotos")).expect(200)).body,
      ).data;
      expect(detail.media.map((m) => m.alt)).toEqual([null, "Frente da casa", "Patio"]);
    });

    it("query invalida: 422; barrio sin localidad; moneda ausente con precio", async () => {
      await list({ page: "0" }).expect(422);
      await list({ neighborhood: "centro" }).expect(422);
      await list({ priceMin: "100" }).expect(422);
      await list({ operation: "venta" }).expect(422);
      await list({ pageSize: "9999" }).expect(422);
    });

    it("no muestra datos de B ni obedece un tenantId de la query o de los headers", async () => {
      const res = await w
        .get(url("/listings", { tenantId: w.tenantId.b }))
        .set("x-tenant-id", w.tenantId.b)
        .expect(200);
      expect(page(res).items.map((i) => i.id)).toEqual([w.h.seed.a.listingId]);
      expect(JSON.stringify(res.body)).not.toContain(w.h.seed.b.listingId);
    });
  });

  describe("GET /public/listings/map", () => {
    it("ubicacion aproximada: centro de la celda (no el punto real), radio 300, determinista y sin direccion", async () => {
      await w.addListing("a", {
        translations: [es(slug("aprox"))],
        property: {
          lat: REAL.lat,
          lng: REAL.lng,
          showExactLocation: false,
          address: "Calle Secreta 999",
        },
      });
      const first = await w.get(url("/listings/map")).expect(200);
      const second = await w.get(url("/listings/map")).expect(200);
      const point = MapOf.parse(first.body).data.points.find((p) => p.slug === slug("aprox"))!;
      expect(point.geo.precision).toBe("approximate");
      if (point.geo.precision !== "approximate") throw new Error("unreachable");
      expect(point.geo.radiusMeters).toBe(300);
      const distance = distanceMeters(REAL, point.geo);
      expect(distance).toBeGreaterThan(0);
      expect(distance).toBeLessThanOrEqual(200);
      // Mismo centro en cada pedido: promediar pedidos no converge al punto real.
      expect(
        MapOf.parse(second.body).data.points.find((p) => p.slug === slug("aprox"))?.geo,
      ).toEqual(point.geo);
      const text = JSON.stringify(first.body);
      expect(text).not.toContain("Calle Secreta 999");
      expect(text).not.toMatch(exactNumber(REAL.lat));
      expect(text).not.toMatch(exactNumber(REAL.lng));
      expect(tags(first)).toBe(`tenant:${w.tenantId.a}:listings`);
    });

    it("showExactLocation: punto exacto; sin coordenadas no hay punto; el centro no depende del idioma ni de la publicacion", async () => {
      const exact = await w.addListing("a", {
        translations: [es(slug("exacta"))],
        property: { lat: REAL.lat, lng: REAL.lng, showExactLocation: true },
      });
      await w.addListing("a", {
        translations: [es(slug("sin-geo"))],
        property: { lat: null, lng: null },
      });
      const points = MapOf.parse((await w.get(url("/listings/map")).expect(200)).body).data.points;
      expect(points.find((p) => p.id === exact.listingId)?.geo).toEqual({
        precision: "exact",
        ...REAL,
      });
      expect(points.map((p) => p.slug)).not.toContain(slug("sin-geo"));
    });

    it("dos publicaciones del mismo inmueble comparten el centro (promediar publicaciones no sirve)", async () => {
      const first = await w.addListing("a", {
        translations: [es(slug("venta"))],
        property: { lat: REAL.lat, lng: REAL.lng },
      });
      // Segunda publicacion (alquiler) del MISMO inmueble.
      const rentId = await w.migrator.query<{ id: string }>(
        `INSERT INTO "Listing" ("tenantId","propertyId","operation","status","priceAmount","priceCurrency")
         VALUES ($1,$2,'rent','draft',100000,'ARS') RETURNING "id"`,
        [w.tenantId.a, first.propertyId],
      );
      await w.migrator.query(
        `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title") VALUES ($1,$2,'es',$3,'Alquiler')`,
        [w.tenantId.a, rentId.rows[0]!.id, slug("alquiler")],
      );
      await w.migrator.query(
        `UPDATE "Listing" SET "status" = 'published', "publishedAt" = now() WHERE "id" = $1`,
        [rentId.rows[0]!.id],
      );
      const points = MapOf.parse((await w.get(url("/listings/map")).expect(200)).body).data.points;
      const sale = points.find((p) => p.slug === slug("venta"))!;
      const rent = points.find((p) => p.slug === slug("alquiler"))!;
      expect(sale.geo).toEqual(rent.geo);
    });

    it("co-ubicacion: inmuebles con las mismas coordenadas (unidades de un edificio) comparten el centro", async () => {
      const units: string[] = [];
      for (const n of ["u1", "u2", "u3"]) {
        const { listingId } = await w.addListing("a", {
          translations: [es(slug(n))],
          property: { lat: REAL.lat, lng: REAL.lng, address: `Edificio Secreto, piso ${n}` },
        });
        units.push(listingId);
      }
      const res = await w.get(url("/listings/map")).expect(200);
      const points = MapOf.parse(res.body).data.points.filter((p) => units.includes(p.id));
      expect(points).toHaveLength(3);
      expect(new Set(points.map((p) => JSON.stringify(p.geo))).size).toBe(1);
      const geo = points[0]!.geo;
      if (geo.precision !== "approximate") throw new Error("unreachable");
      expect(distanceMeters(REAL, geo)).toBeLessThanOrEqual(200);
      expect(JSON.stringify(res.body)).not.toContain("Edificio Secreto");
    });

    it("respeta los filtros y el precio oculto (sin monto, fuera de los filtros por precio)", async () => {
      await w.addListing("a", {
        translations: [es(slug("oculta"))],
        price: { amount: 123_456_700, currency: "USD", visible: false },
      });
      const all = MapOf.parse((await w.get(url("/listings/map")).expect(200)).body).data.points;
      expect(all.find((p) => p.slug === slug("oculta"))?.price).toEqual({ visible: false });
      const priced = await w
        .get(url("/listings/map", { currency: "USD", priceMin: "0" }))
        .expect(200);
      expect(MapOf.parse(priced.body).data.points.map((p) => p.slug)).not.toContain(slug("oculta"));
      expect(JSON.stringify(all)).not.toContain("123456700");
      const rent = await w.get(url("/listings/map", { operation: "rent" })).expect(200);
      expect(MapOf.parse(rent.body).data).toEqual({ points: [], truncated: false });
    });
  });

  describe("GET /public/listings/:locale/:slug", () => {
    it("200 con el detalle completo: ubicacion aproximada, medios, comodidades, ambientes y alternates", async () => {
      const amenity = await w.addCatalog("Amenity", "pileta", "Pileta");
      const room = await w.addCatalog("RoomType", "dormitorio", "Dormitorio");
      const crespo = await w.addLocality({
        slug: "crespo",
        name: "Crespo",
        provinceName: "Entre Rios",
      });
      const centro = await w.addNeighborhood({
        localityId: crespo,
        slug: "centro",
        name: "Centro",
      });
      const created = await w.addListing("a", {
        featured: true,
        expensesAmountArs: 45_000,
        translations: [
          {
            locale: "es",
            slug: "casa-detalle",
            title: "Casa detalle",
            description: "Texto <b>plano</b>.",
          },
          { locale: "pt", slug: "casa-detalhe", title: "Casa detalhe", status: "approved" },
          { locale: "en", slug: "house-draft", title: "House", status: "draft" },
        ],
        property: {
          localityId: crespo,
          neighborhoodId: centro,
          lat: REAL.lat,
          lng: REAL.lng,
          address: "Calle Secreta 999",
          rooms: 4,
          bedrooms: 3,
          bathrooms: 2,
          coveredM2: 120,
          totalM2: 300,
          ageYears: 8,
          condition: "good",
        },
        media: [
          { position: 1, alt: { es: "Segunda" } },
          { position: 0, alt: { es: "Primera" } },
          { type: "tour", position: 2 },
        ],
        amenityIds: [amenity],
        rooms: [{ roomTypeId: room, quantity: 3 }],
      });
      const res = await w.get(url("/listings/es/casa-detalle")).expect(200);
      const d = Detail.parse(res.body).data;
      expect(d).toMatchObject({
        id: created.listingId,
        locale: "es",
        slug: "casa-detalle",
        title: "Casa detalle",
        description: "Texto <b>plano</b>.",
        price: { visible: true, amount: 10_000_000, currency: "USD" },
        expensesAmountArs: 45_000,
        propertyType: { slug: "seed-tipo" },
        rooms: 4,
        bedrooms: 3,
        isFeatured: true,
        amenities: [{ name: "Pileta", slug: "pileta" }],
        roomDetails: [{ name: "Dormitorio", slug: "dormitorio", quantity: 3 }],
        alternates: [
          { locale: "es", slug: "casa-detalle" },
          { locale: "pt", slug: "casa-detalhe" },
        ],
      });
      expect(d.media.map((m) => [m.position, m.alt])).toEqual([
        [0, "Primera"],
        [1, "Segunda"],
      ]);
      expect(d.location).toMatchObject({
        precision: "approximate",
        radiusMeters: 300,
        locality: { name: "Crespo", slug: "crespo" },
        neighborhood: { name: "Centro", slug: "centro" },
      });
      const text = JSON.stringify(res.body);
      for (const forbidden of [
        "Calle Secreta 999",
        "agentId",
        "tenantId",
        "propertyId",
        w.h.seed.a.agentId,
      ]) {
        expect(text, forbidden).not.toContain(forbidden);
      }
      // El punto real no aparece como numero (un centro desplazado puede compartir los primeros decimales).
      expect(text).not.toMatch(exactNumber(REAL.lat));
      expect(text).not.toMatch(exactNumber(REAL.lng));
      expect(tags(res)).toBe(`listing:${created.listingId}`);
      // Mismo contenido en portugues (traduccion aprobada).
      const pt = Detail.parse(
        (await w.get(url("/listings/pt/casa-detalhe")).expect(200)).body,
      ).data;
      expect(pt).toMatchObject({ id: created.listingId, locale: "pt", title: "Casa detalhe" });
    });

    it("showExactLocation: devuelve la direccion y el punto exactos", async () => {
      await w.addListing("a", {
        translations: [es("casa-exacta")],
        property: {
          lat: REAL.lat,
          lng: REAL.lng,
          showExactLocation: true,
          address: "Calle Publica 100",
        },
      });
      const d = Detail.parse((await w.get(url("/listings/es/casa-exacta")).expect(200)).body).data;
      expect(d.location).toMatchObject({
        precision: "exact",
        address: "Calle Publica 100",
        geo: REAL,
      });
    });

    it("precio oculto: sin monto ni moneda; las expensas siguen visibles", async () => {
      await w.addListing("a", {
        translations: [es("casa-oculta")],
        price: { amount: 88_888_800, currency: "USD", visible: false },
        expensesAmountArs: 1_000,
      });
      const res = await w.get(url("/listings/es/casa-oculta")).expect(200);
      const d = Detail.parse(res.body).data;
      expect(d.price).toEqual({ visible: false });
      expect(d.expensesAmountArs).toBe(1_000);
      expect(JSON.stringify(res.body)).not.toContain("88888800");
    });

    it("barrio pendiente: lo ve su tenant; el de otro tenant no existe para A", async () => {
      const crespo = await w.addLocality({ slug: "crespo", name: "Crespo" });
      const own = await w.addNeighborhood({
        localityId: crespo,
        slug: "mio",
        name: "Barrio Mio",
        status: "pending_review",
        tenant: "a",
      });
      const foreign = await w.addNeighborhood({
        localityId: crespo,
        slug: "ajeno",
        name: "Barrio Ajeno",
        status: "pending_review",
        tenant: "b",
      });
      await w.addListing("a", {
        translations: [es("casa-bp1")],
        property: { localityId: crespo, neighborhoodId: own },
      });
      await w.addListing("a", {
        translations: [es("casa-bp2")],
        property: { localityId: crespo, neighborhoodId: foreign },
      });
      const one = Detail.parse((await w.get(url("/listings/es/casa-bp1")).expect(200)).body).data;
      const two = Detail.parse((await w.get(url("/listings/es/casa-bp2")).expect(200)).body).data;
      expect(one.location.neighborhood).toEqual({ name: "Barrio Mio", slug: "mio" });
      expect(two.location.neighborhood).toBeNull();
      expect(JSON.stringify(two)).not.toContain("Barrio Ajeno");
    });

    it("404 NOT_FOUND identico para: pausada, borrador, inexistente, sin traduccion publica, idioma no habilitado, otro tenant y parametros mal formados", async () => {
      await w.addListing("a", { state: "paused", translations: [es("casa-pausada")] });
      await w.addListing("a", { state: "draft", translations: [es("casa-borrador")] });
      await w.addListing("a", {
        translations: [
          es("casa-pt-borrador"),
          { locale: "pt", slug: "casa-rascunho", title: "Rascunho", status: "draft" },
        ],
      });
      await w.addListing("b", { translations: [es("casa-de-b")] });
      const paths = [
        "/listings/es/casa-pausada",
        "/listings/es/casa-borrador",
        "/listings/es/no-existe",
        "/listings/pt/casa-rascunho",
        "/listings/en/casa-pt-borrador",
        "/listings/es/casa-de-b",
        "/listings/xx/casa-pausada",
        "/listings/es/Casa%20Con%20Espacios",
        `/listings/es/${"a".repeat(300)}`,
      ];
      const bodies = new Set<string>();
      for (const path of paths) {
        const res = await w.get(url(path)).expect(404);
        expect(PublicNotFoundResponseSchema.parse(res.body).code, path).toBe("NOT_FOUND");
        bodies.add(JSON.stringify(res.body));
        expect(tags(res)).toBe(`tenant:${w.tenantId.a}:listings`);
      }
      expect(bodies.size).toBe(1);
      // Sin la feature i18n, el portugues aprobado deja de ser publico.
      await w.addListing("a", {
        translations: [
          es("casa-aprobada"),
          { locale: "pt", slug: "casa-aprovada", title: "Aprovada", status: "approved" },
        ],
      });
      await w.get(url("/listings/pt/casa-aprovada")).expect(200);
      w.setFeatures([]);
      await w.get(url("/listings/pt/casa-aprovada")).expect(404);
    });

    it("410 LISTING_GONE solo para una cerrada que estaba publica en ese idioma; sin motivo ni sugerencias", async () => {
      await w.addListing("a", {
        state: "closed",
        translations: [
          es("casa-vendida"),
          { locale: "pt", slug: "casa-vendida-pt", title: "Vendida", status: "draft" },
        ],
      });
      const gone = await w.get(url("/listings/es/casa-vendida")).expect(410);
      expect(PublicGoneResponseSchema.parse(gone.body)).toMatchObject({ code: "LISTING_GONE" });
      const text = JSON.stringify(gone.body);
      expect(text).not.toMatch(/sold|rented|vendid|alquilad|closedReason/i);
      expect(tags(gone)).toBe(`tenant:${w.tenantId.a}:listings`);
      // Su traduccion pt nunca fue publica: ese slug da 404, no 410.
      await w.get(url("/listings/pt/casa-vendida-pt")).expect(404);
    });

    it("una cerrada con traduccion aprobada en pt tambien da 410 en pt", async () => {
      await w.addListing("a", {
        state: "closed",
        translations: [
          es("casa-cerrada"),
          { locale: "pt", slug: "casa-fechada", title: "Fechada", status: "approved" },
        ],
      });
      await w.get(url("/listings/pt/casa-fechada")).expect(410);
    });

    it("el estado se resuelve en cada pedido: pasar de published a paused cambia 200 -> 404", async () => {
      const { listingId } = await w.addListing("a", { translations: [es("casa-cambia")] });
      await w.get(url("/listings/es/casa-cambia")).expect(200);
      await w.migrator.query(`UPDATE "Listing" SET "status" = 'paused' WHERE "id" = $1`, [
        listingId,
      ]);
      await w.get(url("/listings/es/casa-cambia")).expect(404);
    });
  });

  describe("GET /public/locations", () => {
    it("solo localidades y barrios con publicaciones activas y traduccion publica; con conteos", async () => {
      const crespo = await w.addLocality({ slug: "crespo", name: "Crespo" });
      const diamante = await w.addLocality({ slug: "diamante", name: "Diamante" });
      const vacia = await w.addLocality({ slug: "vacia", name: "Sin publicaciones" });
      const centro = await w.addNeighborhood({
        localityId: crespo,
        slug: "centro",
        name: "Centro",
      });
      const norte = await w.addNeighborhood({ localityId: crespo, slug: "norte", name: "Norte" });
      const publish = (
        n: string,
        locality: string,
        neighborhood?: string,
        extra: Partial<ListingSpec> = {},
      ) =>
        w.addListing("a", {
          translations: [es(slug(n))],
          property: {
            localityId: locality,
            ...(neighborhood ? { neighborhoodId: neighborhood } : {}),
          },
          ...extra,
        });
      await publish("l1", crespo, centro);
      await publish("l2", crespo, centro);
      await publish("l3", crespo, norte);
      await publish("l4", crespo);
      await publish("l5", diamante);
      await publish("pausada", vacia, undefined, { state: "paused" });
      await publish("cerrada", vacia, undefined, { state: "closed" });
      await publish("borrador", vacia, undefined, { state: "draft" });
      const res = await w.get(url("/locations")).expect(200);
      const data = Locations.parse(res.body).data;
      expect(data.localities.map((l) => [l.slug, l.count])).toEqual([
        ["crespo", 4],
        ["diamante", 1],
      ]);
      expect(data.localities[0]?.provinceName).toBe("Entre Rios");
      expect(data.localities[0]?.neighborhoods.map((n) => [n.slug, n.count])).toEqual([
        ["centro", 2],
        ["norte", 1],
      ]);
      expect(tags(res)).toBe(`tenant:${w.tenantId.a}:locations`);
      // Nunca una entrada con count 0 ni la localidad sin publicaciones activas.
      expect(JSON.stringify(res.body)).not.toContain("Sin publicaciones");
    });

    it("filtra por operacion y por idioma (solo traducciones publicas de ese idioma)", async () => {
      const crespo = await w.addLocality({ slug: "crespo", name: "Crespo" });
      const diamante = await w.addLocality({ slug: "diamante", name: "Diamante" });
      await w.addListing("a", {
        operation: "rent",
        translations: [
          es(slug("r1")),
          { locale: "pt", slug: "casa-r1", title: "R1", status: "approved" },
        ],
        property: { localityId: crespo },
      });
      await w.addListing("a", {
        translations: [
          es(slug("v1")),
          { locale: "pt", slug: "casa-v1", title: "V1", status: "draft" },
        ],
        property: { localityId: diamante },
      });
      const rent = Locations.parse(
        (await w.get(url("/locations", { operation: "rent" })).expect(200)).body,
      ).data;
      expect(rent.localities.map((l) => l.slug)).toEqual(["crespo"]);
      const pt = Locations.parse(
        (await w.get(url("/locations", { locale: "pt" })).expect(200)).body,
      ).data;
      expect(pt.localities.map((l) => l.slug)).toEqual(["crespo"]);
      const en = Locations.parse(
        (await w.get(url("/locations", { locale: "en" })).expect(200)).body,
      ).data;
      expect(en.localities).toEqual([]);
    });
  });

  describe("GET /public/sitemap", () => {
    it("solo publicadas con traduccion publica, con sus alternates; sin pausadas, cerradas ni borradores", async () => {
      await w.addListing("a", {
        translations: [
          es(slug("bi")),
          { locale: "pt", slug: "casa-bi-pt", title: "Bi", status: "approved" },
          { locale: "en", slug: "house-bi", title: "Bi", status: "draft" },
        ],
      });
      await w.addListing("a", { state: "paused", translations: [es(slug("pausada"))] });
      await w.addListing("a", { state: "closed", translations: [es(slug("cerrada"))] });
      await w.addListing("a", { state: "draft", translations: [es(slug("borrador"))] });
      const res = await w.get(url("/sitemap")).expect(200);
      const data = Sitemap.parse(res.body).data;
      expect(data.locales).toEqual({ default: "es", enabled: ["es", "pt"] });
      expect(data.siteUpdatedAt).toBe("2026-11-10T12:00:00.000Z");
      const all = data.listings.flatMap((l) => l.alternates.map((a) => a.slug));
      expect(all.sort()).toEqual([slug("bi"), "casa-bi-pt", w.h.seed.a.translationSlug].sort());
      expect(all).not.toContain("house-bi");
      for (const hidden of ["pausada", "cerrada", "borrador"]) {
        expect(JSON.stringify(data)).not.toContain(slug(hidden));
      }
      expect(data.listings.find((l) => l.alternates.length === 2)?.alternates[0]?.locale).toBe(
        "es",
      );
      expect(tags(res)).toBe(`tenant:${w.tenantId.a}:sitemap`);
    });

    it("sin la feature i18n el sitemap solo lista el idioma principal", async () => {
      await w.addListing("a", {
        translations: [
          es(slug("bi")),
          { locale: "pt", slug: "casa-bi-pt", title: "Bi", status: "approved" },
        ],
      });
      w.setFeatures([]);
      const data = Sitemap.parse((await w.get(url("/sitemap")).expect(200)).body).data;
      expect(data.locales.enabled).toEqual(["es"]);
      expect(data.listings.flatMap((l) => l.alternates.map((a) => a.locale))).toEqual(["es", "es"]);
    });
  });

  describe("autenticacion, tenant y aislamiento (SEC-02) con las rutas reales", () => {
    const PATHS = [
      "/site",
      "/listings",
      "/listings/map",
      "/locations",
      "/sitemap",
      "/listings/es/casa-con-pileta",
    ];

    it("sin firma, clave inventada, firma de A declarando B, firma de B declarando A y firma vencida: 401 sin datos", async () => {
      const a = w.tenantId.a;
      const b = w.tenantId.b;
      const now = Math.floor(w.h.clock.now().getTime() / 1000);
      for (const path of PATHS) {
        const full = url(path);
        const send = async (headers: Record<string, string>) => {
          let req = request(w.app).get(full);
          for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
          return req;
        };
        const variants: Array<[string, Record<string, string>]> = [
          ["sin firma", {}],
          [
            "clave inventada",
            w.signedHeaders({ method: "GET", url: full, declaredTenantId: a, signWith: "none" }),
          ],
          [
            "firma de A declarando B",
            w.signedHeaders({ method: "GET", url: full, declaredTenantId: b, signWith: "a" }),
          ],
          [
            "firma de B declarando A",
            w.signedHeaders({ method: "GET", url: full, declaredTenantId: a, signWith: "b" }),
          ],
          [
            "vencida",
            w.signedHeaders({
              method: "GET",
              url: full,
              declaredTenantId: a,
              signWith: "a",
              timestamp: now - 3600,
            }),
          ],
        ];
        for (const [label, headers] of variants) {
          const res = await send(headers);
          expect(res.status, `${path} ${label}`).toBe(401);
          expect(res.text).not.toContain(w.h.seed.a.brandName);
          expect(res.text).not.toContain(w.h.seed.b.brandName);
        }
      }
    });

    it("una firma valida de A pide un slug que solo existe en B: 404 indistinguible de un slug inexistente", async () => {
      await w.addListing("b", { translations: [es("solo-de-b", "Titulo exclusivo de B")] });
      const foreign = await w.get(url("/listings/es/solo-de-b")).expect(404);
      const missing = await w.get(url("/listings/es/solo-de-nadie")).expect(404);
      expect(foreign.body).toEqual(missing.body);
      expect(foreign.text).not.toContain("Titulo exclusivo de B");
      // Y B ve el suyo con su propia clave.
      await w.get(url("/listings/es/solo-de-b"), { tenant: "b" }).expect(200);
    });

    it("un cuerpo/headers/query con el tenant de B no cambian el tenant de la respuesta", async () => {
      const res = await w
        .get(url("/site", { tenant: w.tenantId.b, tenantId: w.tenantId.b }))
        .set("x-forwarded-host", w.h.seed.b.domain)
        .expect(200);
      expect(Site.parse(res.body).data.canonicalHost).toBe(w.h.seed.a.domain);
    });

    it("cada tenant recibe solo lo suyo en listado, mapa, locations y sitemap", async () => {
      await w.addListing("b", { translations: [es("solo-de-b")] });
      for (const path of ["/listings", "/listings/map", "/sitemap"]) {
        const a = await w.get(url(path), { tenant: "a" }).expect(200);
        const b = await w.get(url(path), { tenant: "b" }).expect(200);
        expect(JSON.stringify(a.body), path).not.toContain("solo-de-b");
        expect(JSON.stringify(b.body), path).toContain(
          path === "/listings/map" ? w.h.seed.b.listingId : "solo-de-b",
        );
        expect(JSON.stringify(b.body), path).not.toContain(w.h.seed.a.listingId);
      }
    });

    it("el tag de cache de cada ruta lleva solo ids del tenant firmante", async () => {
      for (const path of ["/site", "/listings", "/listings/map", "/locations", "/sitemap"]) {
        const res = await w.get(url(path), { tenant: "b" }).expect(200);
        expect(tags(res), path).toContain(w.tenantId.b);
        expect(tags(res), path).not.toContain(w.tenantId.a);
      }
    });
  });

  describe("rate limit: presupuesto liviano y presupuesto aparte, mas estricto, de las rutas costosas", () => {
    it("por tenant (liviano): sitio, detalle y ubicaciones; no consume el presupuesto de listado, mapa ni sitemap", async () => {
      const limited = await startPublicSiteWorld({ rateLimit: { tenantPerMinute: 2 } });
      try {
        await limited.get(url("/site")).expect(200);
        await limited.get(url("/locations")).expect(200);
        const res = await limited.get(url("/site")).expect(429);
        expect(res.headers["retry-after"]).toBeDefined();
        // Las rutas costosas tienen su propio contador.
        await limited.get(url("/listings")).expect(200);
        await limited.get(url("/sitemap")).expect(200);
        // Otro tenant no se ve afectado.
        await limited.get(url("/site"), { tenant: "b" }).expect(200);
      } finally {
        await limited.close();
      }
    }, 240_000);

    it("por tenant (costoso): listado, mapa y sitemap comparten un tope propio y no tocan el liviano", async () => {
      const limited = await startPublicSiteWorld({ rateLimit: { heavyTenantPerMinute: 2 } });
      try {
        await limited.get(url("/listings")).expect(200);
        await limited.get(url("/listings/map")).expect(200);
        await limited.get(url("/sitemap")).expect(429);
        await limited.get(url("/listings")).expect(429);
        await limited.get(url("/site")).expect(200);
        await limited.get(url("/listings/es/casa-con-pileta")).expect(200);
        await limited.get(url("/listings"), { tenant: "b" }).expect(200);
      } finally {
        await limited.close();
      }
    }, 240_000);

    it("por IP (antes de la firma): frena incluso pedidos sin firma, con presupuesto propio para las rutas costosas", async () => {
      const limited = await startPublicSiteWorld({
        rateLimit: { ipPerMinute: 2, heavyIpPerMinute: 3 },
      });
      try {
        const status = async (path: string): Promise<number> =>
          (await request(limited.app).get(url(path))).status;
        expect([await status("/site"), await status("/site"), await status("/site")]).toEqual([
          401, 401, 429,
        ]);
        // El presupuesto costoso es otro: sigue disponible aunque el liviano ya se agoto.
        expect([
          await status("/listings"),
          await status("/listings/map"),
          await status("/sitemap"),
          await status("/listings"),
        ]).toEqual([401, 401, 401, 429]);
      } finally {
        await limited.close();
      }
    }, 240_000);
  });
});
