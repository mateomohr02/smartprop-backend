import { APPROXIMATE_RADIUS_METERS } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import type {
  PublicCardRow,
  PublicDetailRow,
  PublicMapRow,
} from "../../db/repositories/public-listing.repository.js";
import { distanceMeters } from "./location-privacy.js";
import {
  toCardDto,
  toDetailDto,
  toMapPointDto,
  toPublicPrice,
  type MapperContext,
} from "./public-site.mapper.js";

const ctx: MapperContext = {
  locale: "pt",
  defaultLocale: "es",
  localities: new Map([["loc-1", { name: "Crespo", slug: "crespo" }]]),
  locationKey: ["clave", "de", "prueba", "de", "la", "grilla", "123456"].join("-"),
  tenantId: "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c",
};
const ID = "4a3c9d2f-6e5b-4c7f-8b8d-2e3f4a5b6c7d";
const PROPERTY_ID = "5b4d0e3a-7f6c-4d8a-9c9e-3f4a5b6c7d8e";
const REAL = { lat: -32.0312, lng: -60.3105 };

const card = (overrides: Partial<PublicCardRow> = {}): PublicCardRow => ({
  id: ID,
  operation: "sale",
  slug: "casa-uno",
  title: "Casa uno",
  priceAmount: 14_500_000,
  priceCurrency: "USD",
  propertyTypeName: "Casa",
  propertyTypeSlug: "casa",
  localityId: "loc-1",
  neighborhoodName: null,
  neighborhoodSlug: null,
  coveredM2: 80,
  totalM2: null,
  rooms: 3,
  bedrooms: 2,
  bathrooms: 1,
  expensesAmountArs: null,
  financingAvailable: false,
  isFeatured: false,
  cover: null,
  ...overrides,
});

const detailRow = (overrides: Partial<PublicDetailRow> = {}): PublicDetailRow => ({
  id: ID,
  propertyId: PROPERTY_ID,
  operation: "sale",
  priceAmount: 14_500_000,
  priceCurrency: "USD",
  expensesAmountArs: null,
  financingAvailable: false,
  financingDetail: null,
  isFeatured: false,
  publishedAt: new Date("2026-11-01T10:00:00Z"),
  updatedAt: new Date("2026-11-02T10:00:00Z"),
  propertyTypeName: "Casa",
  propertyTypeSlug: "casa",
  localityId: "loc-1",
  neighborhoodName: null,
  neighborhoodSlug: null,
  address: "Calle Secreta 999",
  lat: REAL.lat,
  lng: REAL.lng,
  showExactLocation: false,
  coveredM2: null,
  totalM2: null,
  rooms: null,
  bedrooms: null,
  bathrooms: null,
  ageYears: null,
  condition: null,
  ...overrides,
});

const parts = (row: PublicDetailRow) => ({
  row,
  slug: "casa-uno",
  title: "Casa uno",
  description: "Texto.",
  media: [],
  amenities: [],
  rooms: [],
  alternates: [{ locale: "pt" as const, slug: "casa-uno" }],
});

describe("mappers publicos", () => {
  it("precio: visible solo con monto y moneda; sin ellos no hay precio publico", () => {
    expect(toPublicPrice(100, "USD")).toEqual({ visible: true, amount: 100, currency: "USD" });
    expect(toPublicPrice(null, null)).toEqual({ visible: false });
    expect(toPublicPrice(100, null)).toEqual({ visible: false });
    expect(toPublicPrice(null, "USD")).toEqual({ visible: false });
  });

  it("tarjeta: sin direccion, coordenadas ni ids internos; localidad con su slug publico", () => {
    const dto = toCardDto(card({ priceAmount: null, priceCurrency: null }), ctx);
    expect(dto.price).toEqual({ visible: false });
    expect(dto.location).toEqual({
      locality: { name: "Crespo", slug: "crespo" },
      neighborhood: null,
    });
    expect(Object.keys(dto).sort()).toEqual(
      [
        "bathrooms",
        "bedrooms",
        "coveredM2",
        "expensesAmountArs",
        "financingAvailable",
        "cover",
        "id",
        "isFeatured",
        "locale",
        "location",
        "operation",
        "price",
        "propertyType",
        "rooms",
        "slug",
        "title",
        "totalM2",
      ].sort(),
    );
  });

  it("portada: el alt sale del idioma pedido y, si falta, del principal; sin texto es null", () => {
    const withAlt = (alt: Record<string, string>) =>
      toCardDto(
        card({
          cover: {
            type: "image",
            cloudinaryId: "smartprop/t/properties/p/x",
            position: 0,
            altByLocale: alt,
          },
        }),
        ctx,
      ).cover?.alt;
    expect(withAlt({ es: "Frente", pt: "Frente da casa" })).toBe("Frente da casa");
    expect(withAlt({ es: "Frente" })).toBe("Frente");
    expect(withAlt({})).toBeNull();
  });

  it("detalle aproximado: sin direccion, geo desplazado y radio 300", () => {
    const dto = toDetailDto(parts(detailRow()), ctx);
    expect(dto.location.precision).toBe("approximate");
    if (dto.location.precision !== "approximate") throw new Error("unreachable");
    expect(dto.location.radiusMeters).toBe(APPROXIMATE_RADIUS_METERS);
    expect("address" in dto.location).toBe(false);
    expect(dto.location.geo).not.toEqual(REAL);
    expect(distanceMeters(REAL, dto.location.geo!)).toBeLessThan(205);
    expect(JSON.stringify(dto)).not.toContain("Calle Secreta");
  });

  it("detalle exacto: direccion y punto reales; sin coordenadas, geo nulo", () => {
    const exact = toDetailDto(parts(detailRow({ showExactLocation: true })), ctx);
    expect(exact.location).toMatchObject({
      precision: "exact",
      address: "Calle Secreta 999",
      geo: REAL,
    });
    const noGeo = toDetailDto(parts(detailRow({ lat: null, lng: null })), ctx);
    expect(noGeo.location).toMatchObject({ precision: "approximate", geo: null });
  });

  it("D32 · tarjeta: expensas (aunque el precio este oculto) y financiacion, sin el texto del detalle", () => {
    const dto = toCardDto(
      card({
        priceAmount: null,
        priceCurrency: null,
        expensesAmountArs: 4_500_000,
        financingAvailable: true,
      }),
      ctx,
    );
    expect(dto.price).toEqual({ visible: false });
    expect(dto).toMatchObject({ expensesAmountArs: 4_500_000, financingAvailable: true });
    expect("financingDetail" in dto).toBe(false);
  });

  it("D32 · detalle: el texto de financiacion sale solo si hay financiacion; si no, null", () => {
    const with_ = toDetailDto(
      parts(detailRow({ financingAvailable: true, financingDetail: "30% y 24 cuotas" })),
      ctx,
    );
    expect(with_).toMatchObject({
      financingAvailable: true,
      financingDetail: "30% y 24 cuotas",
    });
    // Defensa en profundidad: aunque la base trajera un texto huerfano, sin financiacion no sale.
    const without = toDetailDto(
      parts(detailRow({ financingAvailable: false, financingDetail: "huerfano" })),
      ctx,
    );
    expect(without).toMatchObject({ financingAvailable: false, financingDetail: null });
  });

  it("mapa: exacto o centro desplazado; nunca el punto real cuando es aproximado", () => {
    const row: PublicMapRow = {
      id: ID,
      operation: "sale",
      slug: "casa-uno",
      title: "Casa uno",
      priceAmount: null,
      priceCurrency: null,
      propertyId: PROPERTY_ID,
      lat: REAL.lat,
      lng: REAL.lng,
      showExactLocation: false,
      thumbnail: null,
    };
    const approx = toMapPointDto(row, ctx);
    expect(approx.price).toEqual({ visible: false });
    expect(approx.geo).toMatchObject({ precision: "approximate", radiusMeters: 300 });
    expect(approx.geo).not.toMatchObject(REAL);
    expect(toMapPointDto({ ...row, showExactLocation: true }, ctx).geo).toEqual({
      precision: "exact",
      ...REAL,
    });
  });

  it("un dato que viola el contrato publico lanza (no sale): el slug en mayusculas no es publicable", () => {
    expect(() => toCardDto(card({ slug: "Slug Invalido" }), ctx)).toThrow();
  });
});
