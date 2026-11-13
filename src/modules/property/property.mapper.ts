import {
  getCoverMedia,
  type AmenityDto,
  type LocationRef,
  type PropertyDto,
  type PropertyListItemDto,
  type PropertyListingSummaryDto,
  type PropertyMediaDto,
  type PropertyRoomDto,
  type PropertyTypeDto,
} from "@smartprop/shared";
import type { PropertyMediaModel } from "../../db/models/property-media.model.js";
import type { PropertyModel } from "../../db/models/property.model.js";
import type { PropertySearchRow } from "../../db/repositories/property.repository.js";
import type { MediaUrls } from "./property.media-urls.js";

export function toPropertyMediaDto(
  media: PropertyMediaModel,
  coverId: string | undefined,
  urls: MediaUrls,
): PropertyMediaDto {
  return {
    id: media.id,
    type: media.type,
    cloudinaryId: media.cloudinaryId,
    url: urls.url(media.cloudinaryId, media.type),
    thumbnailUrl: urls.thumbnail(media.cloudinaryId, media.type),
    position: media.position,
    isCover: media.id === coverId,
    altByLocale: media.altByLocale,
  };
}

export interface PropertyParts {
  propertyType: PropertyTypeDto;
  locality: LocationRef | null;
  neighborhood: LocationRef | null;
  amenities: AmenityDto[];
  roomDetails: PropertyRoomDto[];
  media: readonly PropertyMediaModel[];
  listings: PropertyListingSummaryDto[];
}

/**
 * Inmueble para el panel (el panel del propio tenant ve `address`, `lat` y `lng` exactos). Lista blanca:
 * nunca `tenantId`. El DTO publico del sitio, que respeta `showExactLocation`, es de M4 (ver README).
 */
export function toPropertyDto(
  property: PropertyModel,
  parts: PropertyParts,
  urls: MediaUrls,
): PropertyDto {
  const ordered = [...parts.media].sort((a, b) => a.position - b.position);
  const coverId = getCoverMedia(ordered)?.id;
  return {
    id: property.id,
    propertyType: parts.propertyType,
    locality: parts.locality,
    neighborhood: parts.neighborhood,
    address: property.address,
    geo:
      property.lat !== null && property.lng !== null
        ? { lat: property.lat, lng: property.lng }
        : null,
    showExactLocation: property.showExactLocation,
    coveredM2: property.coveredM2,
    totalM2: property.totalM2,
    rooms: property.rooms,
    bedrooms: property.bedrooms,
    bathrooms: property.bathrooms,
    ageYears: property.ageYears,
    condition: property.condition,
    amenities: parts.amenities,
    roomDetails: parts.roomDetails,
    media: ordered.map((media) => toPropertyMediaDto(media, coverId, urls)),
    listings: parts.listings,
    createdAt: property.createdAt.toISOString(),
    updatedAt: property.updatedAt.toISOString(),
  };
}

export function toPropertyListItemDto(
  row: PropertySearchRow,
  parts: {
    propertyType: PropertyTypeDto;
    locality: LocationRef | null;
    neighborhood: LocationRef | null;
    listings: PropertyListingSummaryDto[];
  },
  urls: MediaUrls,
): PropertyListItemDto {
  return {
    id: row.id,
    propertyType: parts.propertyType,
    locality: parts.locality,
    neighborhood: parts.neighborhood,
    address: row.address,
    coveredM2: row.coveredM2,
    totalM2: row.totalM2,
    bedrooms: row.bedrooms,
    bathrooms: row.bathrooms,
    coverThumbnailUrl: row.coverCloudinaryId
      ? urls.thumbnail(row.coverCloudinaryId, "image")
      : null,
    listings: parts.listings,
    updatedAt: row.updatedAt.toISOString(),
  };
}
