import {
  LOCALES,
  LocaleSchema,
  ListingSlugSchema,
  MAX_POST_LISTINGS,
  PublicPostDetailDtoSchema,
  PublicPostsPageDtoSchema,
  TenantSiteSchema,
  effectiveLocales,
  hasFeature,
  parseTiptapDocument,
  publicTranslations,
  resolvePublicPostAccess,
  tiptapReadingMinutes,
  type FeatureSet,
  type Locale,
  type PublicListingCardDto,
  type PublicPostDetailDto,
  type PublicPostsPageDto,
  type PublicPostsQuery,
  type PublicRef,
  type SiteLocales,
  type SitemapPostEntryDto,
  type TiptapDoc,
} from "@smartprop/shared";
import { z } from "zod";
import type { PublicListingRepository } from "../../db/repositories/public-listing.repository.js";
import type {
  PublicPostCardRow,
  PublicPostRepository,
} from "../../db/repositories/public-post.repository.js";
import type { TenantSiteRepository } from "../../db/repositories/tenant-site.repository.js";
import { notFound } from "../../shared/http/errors.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import { assignPublicLocalitySlugs } from "../public-site/locality-slugs.js";
import type { SiteFeatureSource } from "../public-site/public-site.config.js";
import { toCardDto, type MapperContext } from "../public-site/public-site.mapper.js";

/** Parametros de ruta de `GET /public/posts/:locale/:slug`. */
export const PublicPostParamsSchema = z.object({ locale: LocaleSchema, slug: ListingSlugSchema });
export type PublicPostParams = z.infer<typeof PublicPostParamsSchema>;

export interface PublicPostServiceDeps {
  sites: TenantSiteRepository;
  posts: PublicPostRepository;
  listings: PublicListingRepository;
  features: SiteFeatureSource;
  /** Secreto de la grilla de la ubicacion aproximada de las tarjetas de publicaciones (`PUBLIC_LOCATION_SECRET`). */
  locationKey: Buffer | string;
}

/**
 * Una respuesta publica que no pasa el schema del contrato (o un documento guardado invalido) es un defecto del servidor:
 * se responde 500 generico. Un `ZodError` crudo llegaria al errorHandler como un 422 con detalle, que NO corresponde a un
 * visitante anonimo.
 */
class PublicPostContractError extends Error {
  constructor(what: string) {
    super(`El contenido publicado no cumple el contrato publico (${what})`);
    this.name = "PublicPostContractError";
  }
}

function checked<T>(what: string, build: () => T): T {
  try {
    return build();
  } catch {
    throw new PublicPostContractError(what);
  }
}

export type PostLookup = { kind: "ok"; post: PublicPostDetailDto } | { kind: "not_found" };

interface SiteContext {
  locales: SiteLocales;
  features: FeatureSet;
}

/** Principal primero y despues el orden de `LOCALES` (estable). */
function orderAlternates<T extends { locale: Locale }>(items: readonly T[], main: Locale): T[] {
  const rank = (locale: Locale): number =>
    locale === main ? -1 : (LOCALES as readonly string[]).indexOf(locale);
  return [...items].sort((a, b) => rank(a.locale) - rank(b.locale));
}

const blank = (value: string | null | undefined): boolean =>
  value === null || value === undefined || value.trim() === "";

/** Documento guardado -> documento normalizado. Uno invalido es un defecto del servidor (no se publica). */
function storedDocument(value: unknown): TiptapDoc {
  const parsed = parseTiptapDocument(value);
  if (!parsed.ok) throw new PublicPostContractError("contenido");
  return parsed.doc;
}

/**
 * Quita del documento publico las tarjetas `listingCard` cuyo id NO esta entre las tarjetas visibles (publicacion pausada,
 * cerrada, borrador, sin traduccion publica, de otro tenant o no mencionada): el visitante no recibe ni siquiera ese id.
 */
export function stripHiddenListingCards(
  doc: TiptapDoc,
  visibleIds: ReadonlySet<string>,
): TiptapDoc {
  const content = doc.content.filter(
    (block) => block.type !== "listingCard" || visibleIds.has(block.attrs.listingId),
  );
  return { type: "doc", content: content.length > 0 ? content : [{ type: "paragraph" }] };
}

/**
 * Blog publico (M7-02; D1.1, D1.4, FUN-05/07 aplicado a notas). Todo corre en la transaccion de tenant que abre la cadena
 * publica: el `tenantId` sale del contexto (la firma HMAC verificada), nunca de la query ni de la URL. Una nota que no es
 * `published`, sin traduccion publica en ese idioma, de otro tenant, inexistente o con la feature `blog` apagada responde
 * 404 identico. NUNCA sale el autor, el estado, el tenant ni el `PostListing` crudo.
 */
export function createPublicPostService(deps: PublicPostServiceDeps) {
  const { sites, posts, listings, features } = deps;

  /** Idiomas y features del tenant del contexto. Sin config publicada el sitio no existe todavia: 404. */
  async function loadSite(): Promise<SiteContext> {
    const row = await sites.findPublished();
    if (!row) throw notFound();
    const parsed = TenantSiteSchema.safeParse(row.config);
    if (!parsed.success) throw new PublicPostContractError("configuracion del sitio");
    const enabled = await features.enabledFeatures(requireTenantId());
    return { locales: effectiveLocales(parsed.data.locales, enabled), features: enabled };
  }

  async function localityRefs(): Promise<Map<string, PublicRef>> {
    const active = await listings.activeLocalities();
    const slugs = assignPublicLocalitySlugs(active);
    const refs = new Map<string, PublicRef>();
    for (const locality of active) {
      refs.set(locality.localityId, { name: locality.name, slug: slugs.get(locality.localityId)! });
    }
    return refs;
  }

  function toCard(row: PublicPostCardRow, locale: Locale) {
    const alt = !blank(row.coverAlt)
      ? row.coverAlt
      : !blank(row.mainCoverAlt)
        ? row.mainCoverAlt
        : null;
    const parsed = parseTiptapDocument(row.contentJson);
    return {
      id: row.id,
      locale,
      slug: row.slug,
      title: row.title,
      excerpt: row.excerpt,
      cover: row.coverCloudinaryId === null ? null : { cloudinaryId: row.coverCloudinaryId, alt },
      // Un documento ilegible no rompe la lista entera: cuenta como 1 minuto (el detalle si falla).
      readingMinutes: parsed.ok ? tiptapReadingMinutes(parsed.doc) : 1,
      publishedAt: row.publishedAt.toISOString(),
    };
  }

  return {
    /**
     * `GET /public/posts`: notas publicadas con traduccion publica en el idioma pedido, de la mas reciente a la mas
     * antigua. Sin la feature `blog`, o con un idioma que el sitio no tiene habilitado, la lista esta vacia (se oculta, no
     * se borra: D1.1). Sin respaldo a otro idioma (D1.4).
     */
    async list(query: PublicPostsQuery): Promise<PublicPostsPageDto> {
      const site = await loadSite();
      const empty = {
        items: [],
        page: query.page,
        pageSize: query.pageSize,
        total: 0,
        totalPages: 0,
      };
      if (!hasFeature(site.features, "blog") || !site.locales.enabled.includes(query.locale)) {
        return empty;
      }
      const { rows, total } = await posts.searchCards(
        { locale: query.locale, defaultLocale: site.locales.default },
        { limit: query.pageSize, offset: (query.page - 1) * query.pageSize },
      );
      return checked("lista", () =>
        PublicPostsPageDtoSchema.parse({
          items: rows.map((row) => toCard(row, query.locale)),
          page: query.page,
          pageSize: query.pageSize,
          total,
          totalPages: Math.ceil(total / query.pageSize),
        }),
      );
    },

    /**
     * `GET /public/posts/:locale/:slug`: 200 solo para una nota `published` con traduccion publica en ese idioma y con la
     * feature `blog` activa (`resolvePublicPostAccess`). Todo lo demas (borrador, archivada, sin traduccion aprobada,
     * idioma no habilitado, slug inexistente, de otro tenant) es 404 y no se distingue.
     */
    async getPost(params: PublicPostParams): Promise<PostLookup> {
      const site = await loadSite();
      const found = await posts.findByUrl(params.locale, params.slug);
      if (!found) return { kind: "not_found" };
      const refs = await posts.translationRefs(found.id);
      const access = resolvePublicPostAccess(
        found.status,
        refs,
        params.locale,
        site.locales,
        site.features,
      );
      if (access.access !== "ok" || !access.translation) return { kind: "not_found" };

      const row = await posts.detail(found.id, params.locale, site.locales.default);
      if (!row) return { kind: "not_found" };
      const stored = storedDocument(row.contentJson);

      // Tarjetas de las publicaciones mencionadas que siguen `published` con traduccion publica en ese idioma
      // (las demas simplemente no se dibujan; las reglas de visibilidad las aplica la misma consulta del listado).
      const mentioned = await posts.mentionedListingIds(found.id);
      let cards: PublicListingCardDto[] = [];
      if (mentioned.length > 0) {
        const { rows } = await listings.searchCards(
          {
            locale: params.locale,
            defaultLocale: site.locales.default,
            ids: mentioned.slice(0, MAX_POST_LISTINGS),
          },
          { sort: "recent", limit: MAX_POST_LISTINGS, offset: 0 },
        );
        const ctx: MapperContext = {
          locale: params.locale,
          defaultLocale: site.locales.default,
          localities: await localityRefs(),
          locationKey: deps.locationKey,
          tenantId: requireTenantId(),
        };
        cards = rows.map((card) => toCardDto(card, ctx));
      }

      const doc = stripHiddenListingCards(stored, new Set(cards.map((card) => card.id)));
      const alternates = orderAlternates(
        publicTranslations(refs, site.locales).map((t) => ({ locale: t.locale, slug: t.slug })),
        site.locales.default,
      );
      const alt = !blank(row.coverAlt)
        ? row.coverAlt
        : !blank(row.mainCoverAlt)
          ? row.mainCoverAlt
          : null;
      return {
        kind: "ok",
        post: checked("detalle", () =>
          PublicPostDetailDtoSchema.parse({
            id: row.id,
            locale: params.locale,
            slug: row.slug,
            title: row.title,
            excerpt: row.excerpt,
            metaTitle: blank(row.metaTitle) ? row.title : row.metaTitle,
            metaDescription: blank(row.metaDescription) ? row.excerpt : row.metaDescription,
            cover:
              row.coverCloudinaryId === null ? null : { cloudinaryId: row.coverCloudinaryId, alt },
            contentJson: doc,
            listings: cards,
            readingMinutes: tiptapReadingMinutes(doc),
            alternates,
            publishedAt: row.publishedAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          }),
        ),
      };
    },
  };
}

export type PublicPostService = ReturnType<typeof createPublicPostService>;

/**
 * Entradas del sitemap para las notas (`GET /public/sitemap`, expand): solo notas `published` con al menos una traduccion
 * publica, y solo con la feature `blog` activa. `alternates` lleva unicamente idiomas con traduccion publica.
 */
export async function buildSitemapPosts(
  rows: Awaited<ReturnType<PublicPostRepository["sitemapRows"]>>,
  locales: SiteLocales,
): Promise<SitemapPostEntryDto[]> {
  const byPost = new Map<
    string,
    {
      updatedAt: Date;
      translations: Array<{
        locale: Locale;
        status: "draft" | "approved";
        slug: string;
        title: string;
      }>;
    }
  >();
  for (const row of rows) {
    const entry = byPost.get(row.id) ?? { updatedAt: row.updatedAt, translations: [] };
    entry.translations.push({
      locale: row.locale,
      status: row.status,
      slug: row.slug,
      title: row.title,
    });
    byPost.set(row.id, entry);
  }
  return [...byPost.values()].flatMap((entry) => {
    const alternates = orderAlternates(
      publicTranslations(entry.translations, locales).map((t) => ({
        locale: t.locale,
        slug: t.slug,
      })),
      locales.default,
    );
    return alternates.length === 0
      ? []
      : [{ updatedAt: entry.updatedAt.toISOString(), alternates }];
  });
}
