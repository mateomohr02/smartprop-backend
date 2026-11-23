import { describe, expect, it } from "vitest";
import {
  buildPublicListingFilter,
  popularityJoin,
  publicListingOrder,
} from "./public-listing.repository.js";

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
    expect(publicListingOrder("price_asc", "USD")).toMatch(
      /^l\."isFeatured" DESC, l\."priceAmount" ASC/,
    );
    expect(publicListingOrder("price_desc", "ARS")).toMatch(
      /^l\."isFeatured" DESC, l\."priceAmount" DESC/,
    );
  });

  it("D41 · las destacadas van primero en TODOS los ordenes, y el orden elegido rige dentro de cada grupo", () => {
    for (const sort of ["recent", "price_asc", "price_desc", "popular"] as const) {
      expect(publicListingOrder(sort, "USD"), sort).toMatch(/^l\."isFeatured" DESC, /);
      expect(publicListingOrder(sort, undefined), sort).toMatch(/^l\."isFeatured" DESC, /);
    }
    // Sin moneda, el orden por precio agrupa por moneda (USD primero) y manda los de precio oculto al final: nunca
    // ordena por el monto de uno oculto (RN-06).
    const asc = publicListingOrder("price_asc", undefined);
    expect(asc).toContain(`WHEN 'USD' THEN 0 ELSE 1`);
    expect(asc).toContain(`(CASE WHEN l."priceVisible" THEN l."priceAmount" END) ASC NULLS LAST`);
    expect(publicListingOrder("price_desc", undefined)).toContain(
      `(CASE WHEN l."priceVisible" THEN l."priceAmount" END) DESC NULLS LAST`,
    );
    expect(asc).not.toMatch(/l\."priceAmount" ASC/);
  });

  it("D41 · popular ordena por vistas de 30 dias con desempate por mas reciente, sin exigir moneda", () => {
    const order = publicListingOrder("popular", undefined);
    expect(order).toBe(
      `l."isFeatured" DESC, COALESCE(vw."n", 0) DESC, l."publishedAt" DESC NULLS LAST, l."id"`,
    );
    expect(order).not.toContain("priceAmount");
  });
});

describe("D41 · union de popularidad (popularityJoin)", () => {
  it("usa el SQL compartido del resumen (dias cerrados + abiertos en vivo) con parametros propios", () => {
    const bind: unknown[] = [TENANT, "es", "es"];
    const open = [
      {
        day: "2026-11-23",
        windowStart: new Date("2026-11-23T03:00:00Z"),
        windowEnd: new Date("2026-11-24T03:00:00Z"),
      },
    ];
    const sql = popularityJoin({ from: "2026-10-25", to: "2026-11-23", open }, bind);
    expect(sql).toContain(`FROM "MetricSummary"`);
    expect(sql).toContain(`FROM unnest(`);
    expect(sql).toContain(`"eventType" = 'property_view'`);
    // El rango no pisa los parametros del filtro ($2 y $3 son el idioma): usa los suyos.
    expect(sql).toContain(`BETWEEN $4::date::date AND $5::date::date`);
    expect(bind.slice(0, 5)).toEqual([TENANT, "es", "es", "2026-10-25", "2026-11-23"]);
    expect(sql).not.toContain("2026-10-25");
  });
});
