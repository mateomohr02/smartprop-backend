import type { LocationSearchResultDto, NeighborhoodDto, PropertyTypeDto } from "@smartprop/shared";
import type {
  FlatCatalogRow,
  LocationRow,
  NeighborhoodRow,
} from "../../db/repositories/catalog.repository.js";

/** Redondea a 4 decimales y acota a 0-1 (`similarity` de pg_trgm es un real). */
export function toSimilarity(score: number): number {
  return Math.min(1, Math.max(0, Math.round(score * 10_000) / 10_000));
}

export function toLocationSearchResultDto(row: LocationRow): LocationSearchResultDto {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    path: row.path,
    reviewStatus: row.reviewStatus,
    ...(row.matchedAlias ? { matchedAlias: row.matchedAlias } : {}),
    similarity: toSimilarity(row.score),
  };
}

/** `isOwn`: lo propuso el tenant de la sesion. No expone `createdByTenantId` ni `aliasOfId`. */
export function toNeighborhoodDto(row: NeighborhoodRow, tenantId: string): NeighborhoodDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    locality: { id: row.localityId, name: row.localityName },
    reviewStatus: row.reviewStatus,
    isOwn: row.createdByTenantId === tenantId,
  };
}

/** Catalogo plano (tipo de inmueble, amenity, ambiente): lista blanca de campos. */
export function toCatalogItemDto(row: FlatCatalogRow): PropertyTypeDto {
  return { id: row.id, name: row.name, slug: row.slug };
}
