import {
  PostDetailDtoSchema,
  PostListItemDtoSchema,
  type ListingStatus,
  type PostDetailDto,
  type PostListItemDto,
  type PostStatus,
  type UserRef,
} from "@smartprop/shared";
import type { PostListingModel } from "../../db/models/post-listing.model.js";
import type { PostModel } from "../../db/models/post.model.js";
import type { PostTranslationModel } from "../../db/models/post-translation.model.js";
import type { PostSearchRow } from "../../db/repositories/post.repository.js";
import type { DeliveryUrls } from "../../integrations/cloudinary/index.js";

/**
 * Filas de la base -> DTOs del panel de `@smartprop/shared` (lista blanca: sin `tenantId`; el autor es `{ id, name }`).
 * Todo DTO se valida con su schema al salir: un documento guardado que no cumpla la lista blanca (no deberia pasar: se
 * normaliza al escribir) es un defecto del servidor y se responde 500 generico, nunca un `ZodError` con datos.
 */

/** URLs de entrega de una imagen de Cloudinary (original y miniatura). */
export type CoverUrls = (cloudinaryId: string) => DeliveryUrls;

/** Una respuesta del panel que no pasa el contrato es un defecto del servidor (500 generico). */
export class PostContractError extends Error {
  constructor(what: string) {
    super(`La nota no cumple el contrato del panel (${what})`);
    this.name = "PostContractError";
  }
}

function checked<T>(what: string, build: () => T): T {
  try {
    return build();
  } catch {
    throw new PostContractError(what);
  }
}

const toCover = (cloudinaryId: string | null, urls: CoverUrls) =>
  cloudinaryId === null
    ? null
    : { cloudinaryId, url: urls(cloudinaryId).url, thumbnailUrl: urls(cloudinaryId).thumbnailUrl };

export interface PostListingRef {
  id: string;
  title: string | null;
  status: ListingStatus;
}

export function toPostDetailDto(
  post: PostModel,
  translations: readonly PostTranslationModel[],
  listings: readonly PostListingRef[],
  author: UserRef | null,
  urls: CoverUrls,
): PostDetailDto {
  return checked("detalle", () =>
    PostDetailDtoSchema.parse({
      id: post.id,
      status: post.status,
      cover: toCover(post.coverCloudinaryId, urls),
      author,
      publishedAt: post.publishedAt?.toISOString() ?? null,
      createdAt: post.createdAt.toISOString(),
      updatedAt: post.updatedAt.toISOString(),
      translations: [...translations]
        .sort((a, b) => a.locale.localeCompare(b.locale))
        .map((t) => ({
          locale: t.locale,
          slug: t.slug,
          title: t.title,
          excerpt: t.excerpt,
          metaTitle: t.metaTitle,
          metaDescription: t.metaDescription,
          coverAlt: t.coverAlt,
          contentJson: t.contentJson,
          status: t.status,
        })),
      listings: listings.map((listing) => ({
        id: listing.id,
        title: listing.title,
        status: listing.status,
      })),
    }),
  );
}

export function toPostListItemDto(
  row: PostSearchRow,
  locales: ReadonlyArray<{ locale: "es" | "pt" | "en"; status: "draft" | "approved" }>,
  author: UserRef | null,
  urls: CoverUrls,
): PostListItemDto {
  return checked("lista", () =>
    PostListItemDtoSchema.parse({
      id: row.id,
      status: row.status satisfies PostStatus,
      cover: toCover(row.coverCloudinaryId, urls),
      author,
      publishedAt: row.publishedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      title: row.title,
      locales: locales.map((l) => ({ locale: l.locale, status: l.status })),
    }),
  );
}

/** Ids de las menciones de una nota (para comparar antes y despues de editar). */
export const mentionIds = (rows: readonly PostListingModel[]): string[] =>
  rows.map((row) => row.listingId);
