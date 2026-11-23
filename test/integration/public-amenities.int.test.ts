import {
  PUBLIC_RESOURCE_TAGS,
  PublicAmenitiesDtoSchema,
  apiSuccessSchema,
} from "@smartprop/shared";
import type request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  startPublicSiteWorld,
  type ListingSpec,
  type PublicSiteWorld,
  type TenantKey,
} from "../../test-utils/public-site-world.js";

const Amenities = apiSuccessSchema(PublicAmenitiesDtoSchema);
const URL_PATH = "/api/v1/public/amenities";

/**
 * D32 · `GET /public/amenities`: las comodidades del catalogo global que usan las publicaciones PUBLICADAS del tenant de la
 * firma, por nombre. Postgres real con RLS (rol `app`), dos tenants (A: es+pt; B: es). Contrato contra `packages/shared`.
 */
describe("D32 · GET /public/amenities", () => {
  let w: PublicSiteWorld;
  let ids: Record<string, string>;
  beforeAll(async () => {
    w = await startPublicSiteWorld();
  }, 240_000);
  beforeEach(async () => {
    await w.reset();
    // La siembra del mundo deja una publicacion por tenant (con "seed-comodidad"): estas pruebas cuentan solo las suyas.
    await w.migrator.query(`UPDATE "Listing" SET "status" = 'paused' WHERE "status" = 'published'`);
    ids = {
      pileta: await w.addCatalog("Amenity", "pileta", "Pileta"),
      aire: await w.addCatalog("Amenity", "aire-acondicionado", "Aire acondicionado"),
      cochera: await w.addCatalog("Amenity", "cochera", "Cochera"),
      quincho: await w.addCatalog("Amenity", "quincho", "Quincho"),
      parrilla: await w.addCatalog("Amenity", "parrilla", "Parrilla"),
      sum: await w.addCatalog("Amenity", "sum", "SUM"),
    };
  });
  afterAll(async () => {
    await w?.close();
  });

  const es = (slug: string) => [{ locale: "es" as const, slug, title: `Casa ${slug}` }];
  const add = (tenant: TenantKey, slug: string, spec: ListingSpec = {}) =>
    w.addListing(tenant, { translations: es(slug), ...spec });
  const get = (query: Record<string, string> = {}, tenant: TenantKey = "a") => {
    const qs = new URLSearchParams(query).toString();
    return w.get(`${URL_PATH}${qs ? `?${qs}` : ""}`, { tenant });
  };
  const slugsOf = (res: request.Response): string[] =>
    Amenities.parse(res.body).data.amenities.map((a) => a.slug);

  it("lista las comodidades de las publicadas, sin repetidos, por nombre, con el contrato de shared", async () => {
    await add("a", "uno", { amenityIds: [ids.pileta!, ids.cochera!] });
    await add("a", "dos", { amenityIds: [ids.cochera!, ids.aire!] });
    const res = await get().expect(200);
    const dto = Amenities.parse(res.body).data;
    expect(dto.amenities).toEqual([
      { name: "Aire acondicionado", slug: "aire-acondicionado" },
      { name: "Cochera", slug: "cochera" },
      { name: "Pileta", slug: "pileta" },
    ]);
    // Lista blanca: solo nombre y slug (ni ids, ni conteos, ni tenant).
    expect(Object.keys(dto.amenities[0]!).sort()).toEqual(["name", "slug"]);
    expect(JSON.stringify(res.body)).not.toContain(ids.pileta);
    expect(JSON.stringify(res.body)).not.toContain(w.tenantId.a);
  });

  it("cache: etiqueta del listado del tenant de la firma, nunca la de otro, y sin cache compartida", async () => {
    await add("a", "uno", { amenityIds: [ids.pileta!] });
    const res = await get().expect(200);
    expect(String(res.headers["x-cache-tags"])).toBe(
      PUBLIC_RESOURCE_TAGS.listings(w.tenantId.a).join(","),
    );
    expect(String(res.headers["x-cache-tags"])).not.toContain(w.tenantId.b);
    expect(res.headers["cache-control"]).toBe("private, no-store");
  });

  it("no lista comodidades usadas solo por publicaciones en borrador, pausadas o cerradas", async () => {
    await add("a", "publicada", { amenityIds: [ids.pileta!] });
    await add("a", "borrador", { state: "draft", amenityIds: [ids.quincho!] });
    await add("a", "pausada", { state: "paused", amenityIds: [ids.parrilla!] });
    await add("a", "cerrada", { state: "closed", amenityIds: [ids.sum!] });
    expect(slugsOf(await get().expect(200))).toEqual(["pileta"]);
  });

  it("aislamiento: no lista comodidades usadas solo por publicaciones de OTRO tenant (y viceversa)", async () => {
    await add("a", "de-a", { amenityIds: [ids.pileta!] });
    await add("b", "de-b", { amenityIds: [ids.cochera!, ids.quincho!] });
    expect(slugsOf(await get({}, "a").expect(200))).toEqual(["pileta"]);
    expect(slugsOf(await get({}, "b").expect(200))).toEqual(["cochera", "quincho"]);
    // Una comodidad compartida la ve cada tenant solo si SUS publicaciones la usan.
    await add("b", "de-b-2", { amenityIds: [ids.pileta!] });
    expect(slugsOf(await get({}, "a").expect(200))).toEqual(["pileta"]);
    expect(slugsOf(await get({}, "b").expect(200))).toEqual(["cochera", "pileta", "quincho"]);
  });

  it("el tenant sale de la firma: un tenantId en la query no lo cambia", async () => {
    await add("b", "de-b", { amenityIds: [ids.quincho!] });
    const res = await get({ tenantId: w.tenantId.b }).expect(200);
    expect(slugsOf(res)).toEqual([]);
  });

  it("idioma: solo cuentan las publicaciones con traduccion publica en ese idioma; no habilitado = lista vacia", async () => {
    await add("a", "solo-es", { amenityIds: [ids.pileta!] });
    await w.addListing("a", {
      translations: [
        { locale: "es", slug: "con-pt", title: "Con pt" },
        { locale: "pt", slug: "com-pt", title: "Com pt", status: "approved" },
      ],
      amenityIds: [ids.cochera!],
    });
    expect(slugsOf(await get({ locale: "es" }).expect(200))).toEqual(["cochera", "pileta"]);
    expect(slugsOf(await get({ locale: "pt" }).expect(200))).toEqual(["cochera"]);
    // B solo tiene espanol: pt no esta habilitado.
    await add("b", "de-b", { amenityIds: [ids.quincho!] });
    expect(slugsOf(await get({ locale: "pt" }, "b").expect(200))).toEqual([]);
    await get({ locale: "xx" }).expect(422);
  });

  it("sin publicaciones con comodidades devuelve una lista vacia (no 404)", async () => {
    await add("a", "sin-comodidades");
    expect(slugsOf(await get().expect(200))).toEqual([]);
  });

  it("consistencia con el filtro: cada slug devuelto, usado como filtro de comodidades, devuelve resultados", async () => {
    await add("a", "uno", { amenityIds: [ids.pileta!, ids.aire!] });
    for (const slug of slugsOf(await get().expect(200))) {
      const list = await w.get(`/api/v1/public/listings?amenities=${slug}`).expect(200);
      expect((list.body as { data: { total: number } }).data.total).toBeGreaterThan(0);
    }
  });

  it("sin firma valida: 401", async () => {
    await w.get(URL_PATH, { signWith: "none" }).expect(401);
    await w.get(URL_PATH, { signWith: "b", declare: w.tenantId.a }).expect(401);
  });
});
