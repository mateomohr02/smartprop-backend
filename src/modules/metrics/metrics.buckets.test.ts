import { SearchBedroomsBucketSchema, SearchPriceBucketSchema } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { bedroomsBucket, priceBucket, PRICE_EDGES } from "./metrics.buckets.js";

describe("bedroomsBucket", () => {
  it.each([
    [null, "any"],
    [0, "any"],
    [1, "1"],
    [2, "2"],
    [3, "3"],
    [4, "4_plus"],
    [10, "4_plus"],
  ] as const)("%s dormitorios -> %s", (bedrooms, expected) => {
    expect(bedroomsBucket(bedrooms)).toBe(expected);
    expect(SearchBedroomsBucketSchema.safeParse(bedroomsBucket(bedrooms)).success).toBe(true);
  });
});

describe("priceBucket", () => {
  const sale = { operation: "sale", currency: "USD" } as const;

  it("sin filtros de precio o sin moneda -> null", () => {
    expect(priceBucket({ ...sale, priceMin: null, priceMax: null })).toBeNull();
    expect(priceBucket({ operation: "sale", currency: null, priceMin: 1, priceMax: 2 })).toBeNull();
  });

  it("usa el tope como precio de referencia; en unidad minima (x100)", () => {
    // 80.000 USD -> rango [50.000, 100.000) USD = [5.000.000, 10.000.000) centavos
    expect(priceBucket({ ...sale, priceMin: null, priceMax: 8_000_000 })).toEqual({
      currency: "USD",
      min: 5_000_000,
      max: 10_000_000,
    });
  });

  it("sin tope usa el minimo ('desde X')", () => {
    expect(priceBucket({ ...sale, priceMin: 12_000_000, priceMax: null })).toEqual({
      currency: "USD",
      min: 10_000_000,
      max: 15_000_000,
    });
  });

  it("bordes: el limite inferior pertenece al rango de arriba ([min, max)); cero va al primero", () => {
    expect(priceBucket({ ...sale, priceMin: null, priceMax: 0 })).toEqual({
      currency: "USD",
      min: 0,
      max: 5_000_000,
    });
    expect(priceBucket({ ...sale, priceMin: null, priceMax: 4_999_999 })?.min).toBe(0);
    expect(priceBucket({ ...sale, priceMin: null, priceMax: 5_000_000 })?.min).toBe(5_000_000);
  });

  it("el ultimo rango no tiene tope", () => {
    expect(priceBucket({ ...sale, priceMin: null, priceMax: 99_999_999_999 })).toEqual({
      currency: "USD",
      min: 40_000_000,
      max: null,
    });
  });

  it("alquiler (y temporal) usa su propia tabla, por moneda", () => {
    expect(
      priceBucket({ operation: "rent", currency: "ARS", priceMin: null, priceMax: 45_000_000 }),
    ).toEqual({ currency: "ARS", min: 30_000_000, max: 60_000_000 });
    expect(
      priceBucket({
        operation: "temporary",
        currency: "ARS",
        priceMin: null,
        priceMax: 45_000_000,
      }),
    ).toEqual({ currency: "ARS", min: 30_000_000, max: 60_000_000 });
  });

  it("sin operacion usa la tabla de venta", () => {
    const withoutOperation = priceBucket({
      operation: null,
      currency: "USD",
      priceMin: null,
      priceMax: 8_000_000,
    });
    expect(withoutOperation).toEqual(priceBucket({ ...sale, priceMin: null, priceMax: 8_000_000 }));
  });

  it("todo rango producido cumple el schema compartido y los limites estan ordenados", () => {
    for (const group of ["sale", "rent"] as const) {
      for (const [currency, edges] of Object.entries(PRICE_EDGES[group])) {
        expect([...edges].sort((a, b) => a - b)).toEqual([...edges]);
        for (const edge of [0, ...edges, edges.at(-1)! * 10]) {
          const bucket = priceBucket({
            operation: group === "sale" ? "sale" : "rent",
            currency: currency as "USD",
            priceMin: null,
            priceMax: edge * 100,
          });
          expect(
            SearchPriceBucketSchema.safeParse(bucket).success,
            `${group} ${currency} ${edge}`,
          ).toBe(true);
        }
      }
    }
  });
});
