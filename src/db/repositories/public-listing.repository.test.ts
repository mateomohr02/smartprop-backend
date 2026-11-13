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

describe("orden del listado (publicListingOrder)", () => {
  it("recientes por defecto; por precio solo con moneda (sin moneda cae a recientes)", () => {
    expect(publicListingOrder("recent", undefined)).toContain(`"publishedAt" DESC`);
    expect(publicListingOrder("price_asc", undefined)).not.toContain("priceAmount");
    expect(publicListingOrder("price_desc", undefined)).not.toContain("priceAmount");
    expect(publicListingOrder("price_asc", "USD")).toMatch(/^l\."priceAmount" ASC/);
    expect(publicListingOrder("price_desc", "ARS")).toMatch(/^l\."priceAmount" DESC/);
  });
});
