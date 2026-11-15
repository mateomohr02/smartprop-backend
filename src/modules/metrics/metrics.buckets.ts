import type {
  ListingOperation,
  PriceCurrency,
  SearchBedroomsBucket,
  SearchPriceBucket,
} from "@smartprop/shared";

/**
 * Rangos de la demanda insatisfecha (D3: "combinacion normalizada en rangos", L06). D3 no fija los limites: los
 * fija M6-03 y son DATO (se ajustan aca, sin tocar la logica). Una busqueda nueva con otros limites no reescribe
 * el resumen ya calculado: cada fila guarda el rango (moneda, minimo, maximo) que uso.
 *
 * Dormitorios (`bedrooms` del filtro "N+"): sin filtro -> `any`; 1, 2 y 3; de 4 en adelante -> `4_plus`. El filtro
 * de ambientes (`rooms`) no entra: el resumen es por dormitorios.
 *
 * Precio: se toma el precio de REFERENCIA de la busqueda = el tope (`priceMax`) si lo trae; si solo trae el minimo,
 * el minimo ("desde X"); sin filtros de precio -> sin rango (`null`). Los limites son por MONEDA y por GRUPO de
 * operacion (venta; alquiler, incluido el temporal), en unidades MAYORES de la moneda (se pasan a la unidad minima
 * x100, como los montos de la API). Sin operacion se usa la tabla de venta. Cada rango es `[min, max)`; el ultimo no
 * tiene tope. Una moneda sin tabla propia usa la de USD.
 */
export const PRICE_EDGES = {
  sale: {
    USD: [50_000, 100_000, 150_000, 250_000, 400_000],
    EUR: [50_000, 100_000, 150_000, 250_000, 400_000],
    ARS: [50_000_000, 100_000_000, 200_000_000, 400_000_000],
    BRL: [250_000, 500_000, 750_000, 1_250_000, 2_000_000],
  },
  rent: {
    USD: [300, 600, 1_000, 1_500],
    EUR: [300, 600, 1_000, 1_500],
    ARS: [300_000, 600_000, 1_000_000, 2_000_000],
    BRL: [1_500, 3_000, 5_000, 8_000],
  },
} as const satisfies Record<"sale" | "rent", Record<PriceCurrency, readonly number[]>>;

const MINOR_UNITS = 100;

export function bedroomsBucket(bedrooms: number | null): SearchBedroomsBucket {
  if (bedrooms === null || bedrooms < 1) return "any";
  if (bedrooms >= 4) return "4_plus";
  return String(bedrooms) as "1" | "2" | "3";
}

export function priceBucket(search: {
  operation: ListingOperation | null;
  currency: PriceCurrency | null;
  priceMin: number | null;
  priceMax: number | null;
}): SearchPriceBucket | null {
  const { currency } = search;
  const reference = search.priceMax ?? search.priceMin;
  if (currency === null || reference === null) return null;
  const group = search.operation === "rent" || search.operation === "temporary" ? "rent" : "sale";
  const edges = PRICE_EDGES[group][currency].map((edge) => edge * MINOR_UNITS);
  const upper = edges.findIndex((edge) => reference < edge);
  const index = upper === -1 ? edges.length : upper;
  return {
    currency,
    min: index === 0 ? 0 : edges[index - 1]!,
    max: index === edges.length ? null : edges[index]!,
  };
}
