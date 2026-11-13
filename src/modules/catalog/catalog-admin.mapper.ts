import type {
  CatalogReviewItemDto,
  LocationSearchResultDto,
  NeighborhoodAdminDto,
} from "@smartprop/shared";
import type {
  AdminNeighborhoodRow,
  ReviewRow,
  SimilarRow,
} from "../../db/repositories/catalog-admin.repository.js";
import { toSimilarity } from "./catalog.mapper.js";

/**
 * Lista blanca de campos del backoffice. No expone `createdByTenantId`: el creador se identifica solo por
 * el slug de su tenant, y unicamente en la bandeja.
 */
export function toNeighborhoodAdminDto(row: AdminNeighborhoodRow): NeighborhoodAdminDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    locality: { id: row.localityId, name: row.localityName },
    reviewStatus: row.reviewStatus,
    aliasOfId: row.aliasOfId,
  };
}

/** Un parecido: solo id, nombre, camino, estado y similitud (nunca el tenant creador de un pendiente ajeno). */
export function toSimilarDto(row: SimilarRow): LocationSearchResultDto {
  return {
    id: row.id,
    kind: "neighborhood",
    name: row.name,
    path: row.path,
    reviewStatus: row.reviewStatus,
    ...(row.matchedAlias ? { matchedAlias: row.matchedAlias } : {}),
    similarity: toSimilarity(row.score),
  };
}

export function toReviewItemDto(row: ReviewRow, similar: SimilarRow[]): CatalogReviewItemDto {
  return {
    neighborhood: toNeighborhoodAdminDto(row),
    path: row.localityPath,
    createdByTenant: { slug: row.tenantSlug },
    createdAt: row.createdAt.toISOString(),
    similar: similar.map(toSimilarDto),
  };
}
