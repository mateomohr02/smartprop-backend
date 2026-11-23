import {
  APPROXIMATE_RADIUS_METERS,
  PublicListingCardDtoSchema,
  PublicListingDetailDtoSchema,
  PublicMapPointDtoSchema,
  resolveLocalizedText,
  type Locale,
  type PublicGeo,
  type PublicListingCardDto,
  type PublicListingDetailDto,
  type PublicLocation,
  type PublicMapPointDto,
  type PublicMedia,
  type PublicPrice,
  type PublicRef,
  type PriceCurrency,
} from "@smartprop/shared";
import type {
  PublicCardRow,
  PublicDetailRow,
  PublicMapRow,
  PublicMediaRow,
} from "../../db/repositories/public-listing.repository.js";
import { approximateCenter } from "./location-privacy.js";

/**
 * Filas de la base -> DTOs publicos de `@smartprop/shared`. Todo DTO se valida con su schema al salir: las
 * listas blancas del contrato descartan cualquier campo que no declaren (defensa en profundidad: aunque una
 * consulta trajera de mas, no sale). NUNCA se copia una fila entera: cada campo se nombra.
 */

/** Idiomas y nombres de localidad con los que se arma un DTO. */
export interface MapperContext {
  locale: Locale;
  defaultLocale: Locale;
  /** `localityId` -> `{ name, slug publico }` (ver `assignPublicLocalitySlugs`). */
  localities: ReadonlyMap<string, PublicRef>;
  /** Secreto de la grilla con la que se ajusta la ubicacion aproximada. */
  locationKey: Buffer | string;
  /** Tenant del contexto: la grilla de la ubicacion aproximada es propia de cada tenant. */
  tenantId: string;
}

export function toPublicPrice(amount: number | null, currency: PriceCurrency | null): PublicPrice {
  // La base ya devuelve NULL para un precio oculto: sin monto o sin moneda no hay precio publico.
  return amount !== null && currency !== null
    ? { visible: true, amount, currency }
    : { visible: false };
}

export function toPublicMedia(media: PublicMediaRow, ctx: MapperContext): PublicMedia {
  return {
    type: media.type,
    cloudinaryId: media.cloudinaryId,
    // Texto alternativo en el idioma pedido, con respaldo al principal; sin texto = decorativa.
    alt: resolveLocalizedText(media.altByLocale, ctx.locale, ctx.defaultLocale),
    position: media.position,
  };
}

function localityRef(localityId: string | null, ctx: MapperContext): PublicRef | null {
  return localityId === null ? null : (ctx.localities.get(localityId) ?? null);
}

const neighborhoodRef = (name: string | null, slug: string | null): PublicRef | null =>
  name !== null && slug !== null ? { name, slug } : null;

export function toCardDto(row: PublicCardRow, ctx: MapperContext): PublicListingCardDto {
  return PublicListingCardDtoSchema.parse({
    id: row.id,
    operation: row.operation,
    locale: ctx.locale,
    slug: row.slug,
    title: row.title,
    price: toPublicPrice(row.priceAmount, row.priceCurrency),
    propertyType: { name: row.propertyTypeName, slug: row.propertyTypeSlug },
    location: {
      locality: localityRef(row.localityId, ctx),
      neighborhood: neighborhoodRef(row.neighborhoodName, row.neighborhoodSlug),
    },
    expensesAmountArs: row.expensesAmountArs,
    financingAvailable: row.financingAvailable,
    coveredM2: row.coveredM2,
    totalM2: row.totalM2,
    rooms: row.rooms,
    bedrooms: row.bedrooms,
    bathrooms: row.bathrooms,
    cover: row.cover ? toPublicMedia(row.cover, ctx) : null,
    isFeatured: row.isFeatured,
  });
}

/** Geo del mapa: exacto, o el centro de la celda con su radio (nunca el punto real). */
function toPublicGeo(
  point: { lat: number; lng: number; showExactLocation: boolean },
  ctx: MapperContext,
): PublicGeo {
  if (point.showExactLocation) return { precision: "exact", lat: point.lat, lng: point.lng };
  const center = approximateCenter(ctx.locationKey, ctx.tenantId, {
    lat: point.lat,
    lng: point.lng,
  });
  return { precision: "approximate", ...center, radiusMeters: APPROXIMATE_RADIUS_METERS };
}

export function toMapPointDto(row: PublicMapRow, ctx: MapperContext): PublicMapPointDto {
  return PublicMapPointDtoSchema.parse({
    id: row.id,
    operation: row.operation,
    locale: ctx.locale,
    slug: row.slug,
    title: row.title,
    price: toPublicPrice(row.priceAmount, row.priceCurrency),
    thumbnail: row.thumbnail ? toPublicMedia(row.thumbnail, ctx) : null,
    geo: toPublicGeo(row, ctx),
  });
}

function toPublicLocation(row: PublicDetailRow, ctx: MapperContext): PublicLocation {
  const refs = {
    locality: localityRef(row.localityId, ctx),
    neighborhood: neighborhoodRef(row.neighborhoodName, row.neighborhoodSlug),
  };
  const hasPoint = row.lat !== null && row.lng !== null;
  if (row.showExactLocation) {
    return {
      precision: "exact",
      ...refs,
      address: row.address,
      geo: hasPoint ? { lat: row.lat!, lng: row.lng! } : null,
    };
  }
  // Ubicacion aproximada: ni la direccion ni las coordenadas reales salen de la API.
  return {
    precision: "approximate",
    ...refs,
    geo: hasPoint
      ? approximateCenter(ctx.locationKey, ctx.tenantId, { lat: row.lat!, lng: row.lng! })
      : null,
    radiusMeters: APPROXIMATE_RADIUS_METERS,
  };
}

export interface DetailParts {
  row: PublicDetailRow;
  slug: string;
  title: string;
  description: string;
  media: PublicMediaRow[];
  amenities: Array<{ name: string; slug: string }>;
  rooms: Array<{ name: string; slug: string; quantity: number }>;
  alternates: Array<{ locale: Locale; slug: string }>;
}

export function toDetailDto(parts: DetailParts, ctx: MapperContext): PublicListingDetailDto {
  const { row } = parts;
  return PublicListingDetailDtoSchema.parse({
    id: row.id,
    operation: row.operation,
    locale: ctx.locale,
    slug: parts.slug,
    title: parts.title,
    description: parts.description,
    price: toPublicPrice(row.priceAmount, row.priceCurrency),
    expensesAmountArs: row.expensesAmountArs,
    financingAvailable: row.financingAvailable,
    financingDetail: row.financingAvailable ? row.financingDetail : null,
    propertyType: { name: row.propertyTypeName, slug: row.propertyTypeSlug },
    location: toPublicLocation(row, ctx),
    coveredM2: row.coveredM2,
    totalM2: row.totalM2,
    rooms: row.rooms,
    bedrooms: row.bedrooms,
    bathrooms: row.bathrooms,
    ageYears: row.ageYears,
    condition: row.condition,
    amenities: parts.amenities.map(({ name, slug }) => ({ name, slug })),
    roomDetails: parts.rooms.map(({ name, slug, quantity }) => ({ name, slug, quantity })),
    media: parts.media.map((media) => toPublicMedia(media, ctx)),
    alternates: parts.alternates,
    isFeatured: row.isFeatured,
    // Una publicada siempre tiene `publishedAt`; el respaldo evita un 500 por un dato inconsistente.
    publishedAt: (row.publishedAt ?? row.updatedAt).toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}
