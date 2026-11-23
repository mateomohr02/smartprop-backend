import { describe, expect, it } from "vitest";
import { buildPublicListingFilter, publicListingOrder } from "./public-listing.repository.js";

const TENANT = "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c";
const base = { locale: "es", defaultLocale: "es" } as const;

describe("filtro de la API publica (buildPublicListingFilter)", () => {
  it("siempre lleva el tenant, solo publicadas y solo traducciones publicas del idioma pedido", () => {
    const { where, bind } = buildPublicListingFilter(TENANT, base);
    expect(where).toContain(`l."tenantId" = $1::uuid`);
    expect(where).toContain(`l."status" = 'published'`);
    expect(where).toContain(`t."locale" = $2::text`);
    expect(where).toContain(`(t."locale" = $3::text OR t."status" = 'approved')`);
    expect(bind).toEqual([TENANT, "es", "es"]);
  });

  it("precio oculto: cualquier moneda o precio exige priceVisible = true", () => {
    const { where } = buildPublicListingFilter(TENANT, { ...base, currency: "USD" });
    expect(where).toContain(`l."priceVisible" = true`);
    const none = buildPublicListingFilter(TENANT, base).where;
    expect(none).not.toContain("priceVisible");
    expect(none).not.toContain("priceAmount");
  });

  it("los valores del visitante viajan como parametros, nunca en el SQL", () => {
    const hostile = '\'; DROP TABLE "Listing"; --';
    const { where, bind } = buildPublicListingFilter(TENANT, {
      ...base,
      propertyType: hostile,
      neighborhood: hostile,
      operation: "sale",
      currency: "USD",
      priceMin: 100,
      priceMax: 200,
      rooms: 2,
      bedrooms: 1,
      featured: true,
      localityId: TENANT,
    });
    expect(where).not.toContain("DROP");
    expect(bind.filter((value) => value === hostile)).toHaveLength(2);
    expect(where).toMatch(/\$\d+::bigint/);
  });

  it("los limites de precio solo aplican con moneda (sin moneda se ignoran)", () => {
    const { where } = buildPublicListingFilter(TENANT, { ...base, priceMin: 1, priceMax: 2 });
    expect(where).not.toContain("priceAmount");
  });
});

describe("D32 · filtros por caracteristicas, comodidades, expensas y financiacion", () => {
  it("sin los filtros nuevos el SQL no cambia", () => {
    const { where } = buildPublicListingFilter(TENANT, base);
    expect(where).not.toContain("PropertyAmenity");
    expect(where).not.toContain("bathrooms");
    expect(where).not.toContain("expensesAmountArs");
    expect(where).not.toContain("financingAvailable");
  });

  it("banos y superficie son minimos del inmueble; expensas es un maximo en unidad minima; financiacion exige true", () => {
    const { where, bind } = buildPublicListingFilter(TENANT, {
      ...base,
      bathrooms: 2,
      totalM2Min: 120,
      expensesMax: 8_000_000,
      financing: true,
    });
    expect(where).toMatch(/p\."bathrooms" >= \$\d+::integer/);
    expect(where).toMatch(/p\."totalM2" >= \$\d+::integer/);
    expect(where).toMatch(/l\."expensesAmountArs" <= \$\d+::bigint/);
    expect(where).toContain(`l."financingAvailable" = true`);
    expect(bind).toEqual(expect.arrayContaining([2, 120, 8_000_000]));
  });

  it("financing=false no filtra (el filtro es solo 'con financiacion')", () => {
    const { where } = buildPublicListingFilter(TENANT, { ...base, financing: false });
    expect(where).not.toContain("financingAvailable");
  });

  it("comodidades: subconsulta por tenant con HAVING count = n (se exigen TODAS), slugs como parametros", () => {
    const hostile = '\'; DROP TABLE "Amenity"; --';
    const { where, bind } = buildPublicListingFilter(TENANT, {
      ...base,
      amenities: ["pileta", "cochera", "pileta", hostile],
    });
    expect(where).toContain(`FROM "PropertyAmenity" pa`);
    expect(where).toContain(`pa."tenantId" = $1::uuid`);
    expect(where).toMatch(/HAVING count\(DISTINCT a\."slug"\) = \$\d+::integer/);
    expect(where).not.toContain("DROP");
    // Los slugs repetidos se cuentan una vez: 3 distintos.
    expect(bind).toContainEqual(["pileta", "cochera", hostile]);
    expect(bind).toContain(3);
  });

  it("una lista de comodidades vacia no agrega condicion", () => {
    const { where } = buildPublicListingFilter(TENANT, { ...base, amenities: [] });
    expect(where).not.toContain("PropertyAmenity");
  });

  it("los filtros nuevos no tocan la regla de precio oculto", () => {
    const { where } = buildPublicListingFilter(TENANT, { ...base, expensesMax: 1, bathrooms: 1 });
    expect(where).not.toContain("priceVisible");
    expect(where).not.toContain("priceAmount");
  });
});

describe("orden del listado (publicListingOrder)", () => {
  it("recientes por defecto; por precio solo con moneda (sin moneda cae a recientes)", () => {
    expect(publicListingOrder("recent", undefined)).toContain(`"publishedAt" DESC`);
    expect(publicListingOrder("price_asc", undefined)).not.toContain("priceAmount");
    expect(publicListingOrder("price_desc", undefined)).not.toContain("priceAmount");
    expect(publicListingOrder("price_asc", "USD")).toMatch(/^l\."priceAmount" ASC/);
    expect(publicListingOrder("price_desc", "ARS")).toMatch(/^l\."priceAmount" DESC/);
  });
});
