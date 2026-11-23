import { PublicMapQuerySchema, type ListingStatus } from "@smartprop/shared";
import type { Transaction } from "sequelize";
import { describe, expect, it } from "vitest";
import type {
  PublicDetailRow,
  PublicListingRepository,
  PublicMapRow,
  TranslationRow,
} from "../../db/repositories/public-listing.repository.js";
import type { TenantSiteRepository } from "../../db/repositories/tenant-site.repository.js";
import { defaultSiteConfig } from "../../db/seeds/data/default-site-config.js";
import { runWithContext } from "../../shared/tenancy/context.js";
import type { SiteFeatureSource } from "./public-site.config.js";
import { createPublicSiteService } from "./public-site.service.js";

const TENANT = "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c";
const LISTING = "4a3c9d2f-6e5b-4c7f-8b8d-2e3f4a5b6c7d";
const inContext = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext(
    {
      kind: "tenant",
      tenantId: TENANT,
      userId: null,
      auditTenantId: null,
      transaction: {} as Transaction,
    },
    fn,
  );

function tr(
  locale: "es" | "pt",
  status: "draft" | "approved",
  slug = `casa-${locale}`,
): TranslationRow {
  return { locale, status, slug, title: `Casa ${locale}`, description: "d", updatedAt: new Date() };
}

const row = (): PublicDetailRow => ({
  id: LISTING,
  propertyId: "5b4d0e3a-7f6c-4d8a-9c9e-3f4a5b6c7d8e",
  operation: "sale",
  priceAmount: 1,
  priceCurrency: "USD",
  expensesAmountArs: null,
  financingAvailable: false,
  financingDetail: null,
  isFeatured: false,
  publishedAt: new Date("2026-11-01T00:00:00Z"),
  updatedAt: new Date("2026-11-01T00:00:00Z"),
  propertyTypeName: "Casa",
  propertyTypeSlug: "casa",
  localityId: null,
  neighborhoodName: null,
  neighborhoodSlug: null,
  address: "Calle 1",
  lat: null,
  lng: null,
  showExactLocation: false,
  coveredM2: null,
  totalM2: null,
  rooms: null,
  bedrooms: null,
  bathrooms: null,
  ageYears: null,
  condition: null,
});

interface Fakes {
  status: ListingStatus;
  translations: TranslationRow[];
  config: unknown;
  published: boolean;
  mapRows: PublicMapRow[];
  calls: string[];
  features: readonly string[];
  amenities: Array<{ name: string; slug: string }>;
}

function build(overrides: Partial<Fakes> = {}) {
  const fake: Fakes = {
    status: "published",
    translations: [tr("es", "draft")],
    config: defaultSiteConfig({ locales: ["es", "pt"] }),
    published: true,
    mapRows: [],
    calls: [],
    features: ["i18n", "blog"],
    amenities: [],
    ...overrides,
  };
  const sites: TenantSiteRepository = {
    findPublished: () =>
      Promise.resolve(
        fake.published
          ? {
              config: fake.config,
              version: 1,
              publishedAt: new Date("2026-11-10T00:00:00Z"),
              domain: "inmo.example.com",
              legalName: null,
              brokerLicense: null,
            }
          : null,
      ),
  };
  const listings = {
    activeLocalities: () => {
      fake.calls.push("localities");
      return Promise.resolve([]);
    },
    findByUrl: (_locale: string, slug: string) => {
      fake.calls.push("findByUrl");
      return Promise.resolve(slug === "inexistente" ? null : { id: LISTING, status: fake.status });
    },
    translations: () => Promise.resolve(fake.translations),
    detail: () => Promise.resolve(row()),
    media: () => Promise.resolve([]),
    amenities: () => Promise.resolve([]),
    rooms: () => Promise.resolve([]),
    searchMapPoints: (_filter: unknown, limit: number) => {
      fake.calls.push(`map:${String(limit)}`);
      return Promise.resolve(fake.mapRows);
    },
    searchCards: () => {
      fake.calls.push("cards");
      return Promise.resolve({ rows: [], total: 0 });
    },
    usedAmenities: (filter: { locale: string }) => {
      fake.calls.push(`amenities:${filter.locale}`);
      return Promise.resolve(fake.amenities);
    },
    locationCounts: () => {
      fake.calls.push("locations");
      return Promise.resolve([]);
    },
  } as unknown as PublicListingRepository;
  const features: SiteFeatureSource = {
    enabledFeatures: () => Promise.resolve(fake.features as never),
  };
  return {
    fake,
    service: createPublicSiteService({ sites, listings, features, locationKey: "s" }),
  };
}

const mapPoint = (n: number): PublicMapRow => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  operation: "sale",
  slug: `casa-${String(n)}`,
  title: "Casa",
  priceAmount: 1,
  priceCurrency: "USD",
  propertyId: `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  lat: -32,
  lng: -60,
  showExactLocation: true,
  thumbnail: null,
});

describe("servicio publico: getListing (FUN-05, FUN-07, L02)", () => {
  const cases: Array<{
    name: string;
    status: ListingStatus;
    translations: TranslationRow[];
    locale: "es" | "pt";
    slug?: string;
    expected: "ok" | "not_found" | "gone";
  }> = [
    {
      name: "published + es",
      status: "published",
      translations: [tr("es", "draft")],
      locale: "es",
      expected: "ok",
    },
    {
      name: "published + pt aprobada",
      status: "published",
      translations: [tr("es", "draft"), tr("pt", "approved")],
      locale: "pt",
      expected: "ok",
    },
    {
      name: "published + pt en borrador",
      status: "published",
      translations: [tr("es", "draft"), tr("pt", "draft")],
      locale: "pt",
      expected: "not_found",
    },
    {
      name: "paused",
      status: "paused",
      translations: [tr("es", "draft")],
      locale: "es",
      expected: "not_found",
    },
    {
      name: "draft",
      status: "draft",
      translations: [tr("es", "draft")],
      locale: "es",
      expected: "not_found",
    },
    {
      name: "closed + es publica",
      status: "closed",
      translations: [tr("es", "draft")],
      locale: "es",
      expected: "gone",
    },
    {
      name: "closed + pt aprobada",
      status: "closed",
      translations: [tr("es", "draft"), tr("pt", "approved")],
      locale: "pt",
      expected: "gone",
    },
    {
      name: "closed + pt que nunca fue publica",
      status: "closed",
      translations: [tr("es", "draft"), tr("pt", "draft")],
      locale: "pt",
      expected: "not_found",
    },
    {
      name: "slug inexistente",
      status: "published",
      translations: [],
      locale: "es",
      slug: "inexistente",
      expected: "not_found",
    },
  ];
  for (const c of cases) {
    it(c.name, async () => {
      const { service } = build({ status: c.status, translations: c.translations });
      const result = await inContext(() =>
        service.getListing({ locale: c.locale, slug: c.slug ?? "casa-es" }),
      );
      expect(result.kind).toBe(c.expected);
    });
  }

  it("sin la feature i18n el portugues aprobado deja de ser publico (404); una cerrada tampoco es 410", async () => {
    const approved = [tr("es", "draft"), tr("pt", "approved")];
    const open = build({ translations: approved, features: [] });
    expect(
      (await inContext(() => open.service.getListing({ locale: "pt", slug: "casa-pt" }))).kind,
    ).toBe("not_found");
    const closed = build({ translations: approved, status: "closed", features: [] });
    expect(
      (await inContext(() => closed.service.getListing({ locale: "pt", slug: "casa-pt" }))).kind,
    ).toBe("not_found");
  });

  it("el detalle lista como alternates solo las traducciones publicas, principal primero", async () => {
    const { service } = build({
      translations: [tr("pt", "approved"), tr("es", "draft")],
    });
    const result = await inContext(() => service.getListing({ locale: "es", slug: "casa-es" }));
    if (result.kind !== "ok") throw new Error("se esperaba ok");
    expect(result.listing.alternates.map((a) => a.locale)).toEqual(["es", "pt"]);
  });
});

describe("servicio publico: mapa, listado y ubicaciones", () => {
  it("el mapa pide uno mas que el tope y marca `truncated` sin pasarse de 500 puntos", async () => {
    const { service, fake } = build({
      mapRows: Array.from({ length: 501 }, (_, i) => mapPoint(i + 1)),
    });
    const query = PublicMapQuerySchema.parse({});
    const map = await inContext(() => service.listMap(query));
    expect(fake.calls).toContain("map:501");
    expect(map.points).toHaveLength(500);
    expect(map.truncated).toBe(true);
    const few = build({ mapRows: [mapPoint(1)] });
    expect((await inContext(() => few.service.listMap(query))).truncated).toBe(false);
  });

  it("las localidades activas se consultan una sola vez por request (cache por transaccion)", async () => {
    const { service, fake } = build();
    await inContext(async () => {
      await service.listListings({ page: 1, pageSize: 12, sort: "recent" });
      await service.listMap(PublicMapQuerySchema.parse({}));
      await service.listLocations({});
    });
    expect(fake.calls.filter((call) => call === "localities")).toHaveLength(1);
    // Otro request (otra transaccion) vuelve a consultar: nada se comparte entre requests.
    await inContext(() => service.listMap(PublicMapQuerySchema.parse({})));
    expect(fake.calls.filter((call) => call === "localities")).toHaveLength(2);
  });

  it("un idioma no habilitado no consulta la base: respuesta vacia", async () => {
    const { service, fake } = build();
    const map = await inContext(() =>
      service.listMap(PublicMapQuerySchema.parse({ locale: "en" })),
    );
    expect(map).toEqual({ points: [], truncated: false });
    expect(fake.calls.filter((call) => call !== "localities")).toEqual([]);
    const locations = await inContext(() => service.listLocations({ locale: "en" }));
    expect(locations).toEqual({ localities: [] });
    expect(fake.calls.filter((call) => call !== "localities")).toEqual([]);
  });

  it("sin config publicada o sin dominio, el sitio no existe (404); una config invalida es un error generico", async () => {
    const unpublished = build({ published: false });
    await expect(inContext(() => unpublished.service.getSite())).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(
      inContext(() => unpublished.service.listListings({ page: 1, pageSize: 12, sort: "recent" })),
    ).rejects.toMatchObject({ statusCode: 404 });
    const broken = build({ config: { secreto: "no-salir" } });
    const error = await inContext(() => broken.service.getSite()).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error?.name).toBe("PublicContractError");
    expect(error?.message).not.toContain("no-salir");
  });
});

describe("D32 · GET /public/amenities (listAmenities)", () => {
  it("devuelve nombre y slug ordenados por nombre en el orden del espanol (sin distinguir acentos ni mayusculas)", async () => {
    const { service } = build({
      amenities: [
        { name: "Pileta", slug: "pileta" },
        { name: "Aire acondicionado", slug: "aire-acondicionado" },
        { name: "Ascensor", slug: "ascensor" },
        { name: "Cochera", slug: "cochera" },
        { name: "Cochera", slug: "cochera-cubierta" },
        { name: "Quincho", slug: "quincho" },
        { name: "Ñandú", slug: "nandu" },
        { name: "Parrilla", slug: "parrilla" },
      ],
    });
    const dto = await inContext(() => service.listAmenities({}));
    expect(dto.amenities.map((a) => a.slug)).toEqual([
      "aire-acondicionado",
      "ascensor",
      "cochera",
      "cochera-cubierta",
      "nandu",
      "parrilla",
      "pileta",
      "quincho",
    ]);
    expect(Object.keys(dto.amenities[0]!).sort()).toEqual(["name", "slug"]);
  });

  it("sin idioma usa el principal del sitio; un idioma no habilitado da lista vacia sin consultar la base", async () => {
    const { service, fake } = build({ amenities: [{ name: "Pileta", slug: "pileta" }] });
    await inContext(() => service.listAmenities({}));
    expect(fake.calls).toContain("amenities:es");
    const off = build({ features: [], amenities: [{ name: "Pileta", slug: "pileta" }] });
    expect(await inContext(() => off.service.listAmenities({ locale: "pt" }))).toEqual({
      amenities: [],
    });
    expect(off.fake.calls.some((call) => call.startsWith("amenities"))).toBe(false);
  });
});
