import {
  LISTING_LOCALES,
  type ListingDetailDto,
  type ListingDto,
  type ListingListItemDto,
  type ListingStatusHistoryDto,
  type ListingTranslationDto,
  type PropertyListingSummaryDto,
  type UserRef,
} from "@smartprop/shared";
import type { ListingSearchRow } from "../../db/repositories/listing.repository.js";
import type { ListingModel } from "../../db/models/listing.model.js";
import type { ListingStatusHistoryModel } from "../../db/models/listing-status-history.model.js";
import type { ListingTranslationModel } from "../../db/models/listing-translation.model.js";
import { daysOnMarket } from "./listing.days.js";

const LOCALE_ORDER: ReadonlyMap<string, number> = new Map(
  LISTING_LOCALES.map((locale, index) => [locale, index]),
);

export interface TimeContext {
  now: Date;
  /** `Tenant.timezone` (IANA). */
  timeZone: string;
}

export function toTranslationDto(row: ListingTranslationModel): ListingTranslationDto {
  return {
    locale: row.locale,
    slug: row.slug,
    title: row.title,
    description: row.description,
    status: row.status,
  };
}

/** Publicacion para el panel. Lista blanca: nunca `tenantId`. */
export function toListingDto(
  listing: ListingModel,
  translations: readonly ListingTranslationModel[],
  agent: UserRef | null,
  time: TimeContext,
): ListingDto {
  return {
    id: listing.id,
    propertyId: listing.propertyId,
    operation: listing.operation,
    status: listing.status,
    closedReason: listing.closedReason,
    priceAmount: listing.priceAmount,
    priceCurrency: listing.priceCurrency,
    priceVisible: listing.priceVisible,
    expensesAmountArs: listing.expensesAmountArs,
    financingAvailable: listing.financingAvailable,
    financingDetail: listing.financingDetail,
    isFeatured: listing.isFeatured,
    agent,
    translations: [...translations]
      .sort((a, b) => (LOCALE_ORDER.get(a.locale) ?? 99) - (LOCALE_ORDER.get(b.locale) ?? 99))
      .map(toTranslationDto),
    publishedAt: listing.publishedAt?.toISOString() ?? null,
    daysOnMarket: daysOnMarket(listing.publishedAt, listing.closedAt, time.now, time.timeZone),
    createdAt: listing.createdAt.toISOString(),
    updatedAt: listing.updatedAt.toISOString(),
  };
}

export function toHistoryDto(
  row: ListingStatusHistoryModel,
  users: ReadonlyMap<string, UserRef>,
): ListingStatusHistoryDto {
  return {
    id: row.id,
    listingId: row.listingId,
    from: row.fromStatus,
    to: row.toStatus,
    closedReason: row.closedReason,
    user: row.userId ? (users.get(row.userId) ?? null) : null,
    at: row.createdAt.toISOString(),
  };
}

export function toListingDetailDto(
  listing: ListingDto,
  history: readonly ListingStatusHistoryDto[],
): ListingDetailDto {
  return { ...listing, history: [...history] };
}

/** Fila de `GET /listings`. `buildThumbnail` arma la miniatura de la portada (Cloudinary) desde su id. */
export function toListingListItemDto(
  row: ListingSearchRow,
  time: TimeContext,
  buildThumbnail: (cloudinaryId: string) => string,
  stats: { leadCount: number | null; visits30d: number | null } = {
    leadCount: null,
    visits30d: null,
  },
): ListingListItemDto {
  return {
    id: row.id,
    propertyId: row.propertyId,
    operation: row.operation,
    status: row.status,
    closedReason: row.closedReason,
    title: row.title,
    priceAmount: row.priceAmount,
    priceCurrency: row.priceCurrency,
    priceVisible: row.priceVisible,
    isFeatured: row.isFeatured,
    agent: row.agentId && row.agentName ? { id: row.agentId, name: row.agentName } : null,
    coverThumbnailUrl: row.coverCloudinaryId ? buildThumbnail(row.coverCloudinaryId) : null,
    locality:
      row.localityId && row.localityName ? { id: row.localityId, name: row.localityName } : null,
    daysOnMarket: daysOnMarket(row.publishedAt, row.closedAt, time.now, time.timeZone),
    leadCount: stats.leadCount,
    visits30d: stats.visits30d,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Resumen de una publicacion dentro de un inmueble. `title` es el del idioma por defecto si existe. */
export function toListingSummaryDto(
  listing: ListingModel,
  title: string | null,
): PropertyListingSummaryDto {
  return {
    id: listing.id,
    operation: listing.operation,
    status: listing.status,
    priceAmount: listing.priceAmount,
    priceCurrency: listing.priceCurrency,
    priceVisible: listing.priceVisible,
    title,
  };
}
