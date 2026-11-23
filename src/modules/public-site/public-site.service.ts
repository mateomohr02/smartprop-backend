import {
  LOCALES,
  MAP_POINTS_MAX,
  PublicAmenitiesDtoSchema,
  PublicLocationsDtoSchema,
  PublicSiteDtoSchema,
  SitemapDtoSchema,
  TenantSiteSchema,
  addDays,
  effectiveLocales,
  hasFeature,
  publicTranslations,
  resolvePublicListingAccess,
  toDayKey,
  toPublicSiteDto,
  type Locale,
  type PublicListingCardDto,
  type PublicListingDetailDto,
  type PublicListingParams,
  type PublicListingsPageDto,
  type PublicListingsQuery,
  type PublicAmenitiesDto,
  type PublicAmenitiesQuery,
  type PublicLocationsDto,
  type PublicLocationsQuery,
  type PublicMapDto,
  type PublicMapQuery,
  type PublicRef,
  type PublicSiteDto,
  type SiteLocales,
  type SitemapDto,
  type FeatureSet,
  type TenantSite,
  type TranslationRef,
} from "@smartprop/shared";
import type {
  PublicListingFilter,
  PublicListingRepository,
} from "../../db/repositories/public-listing.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import type { OpenWindowsResolver } from "../metrics/metrics.open-windows.js";
import type { PublicPostRepository } from "../../db/repositories/public-post.repository.js";
import type { TenantSiteRepository } from "../../db/repositories/tenant-site.repository.js";
import { notFound } from "../../shared/http/errors.js";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { buildSitemapPosts } from "../blog/blog.public.service.js";
import { assignPublicLocalitySlugs } from "./locality-slugs.js";
import { toCardDto, toDetailDto, toMapPointDto, type MapperContext } from "./public-site.mapper.js";
import type { SiteFeatureSource } from "./public-site.config.js";

export interface PublicSiteServiceDeps {
  sites: TenantSiteRepository;
  listings: PublicListingRepository;
  features: SiteFeatureSource;
  /** Secreto de la grilla de la ubicacion aproximada (`PUBLIC_LOCATION_SECRET`). */
  locationKey: Buffer | string;
  /** Notas del blog para el sitemap (M7-02). Sin esto el sitemap no lleva `posts`. */
  posts?: PublicPostRepository;
  /**
   * D41: lo que necesita el orden `popular` (vistas del detalle de 30 dias: dias cerrados del resumen mas dias abiertos
   * en vivo). Sin esto `popular` cae a "recientes" (solo pruebas unitarias: las rutas siempre lo pasan).
   */
  popularity?: { clock: Clock; openWindows: OpenWindowsResolver };
}

/** Dias de la ventana de popularidad (D41): los mismos 30 de `visits30d` del panel. */
export const POPULARITY_WINDOW_DAYS = 30;

/**
 * Una respuesta publica que no pasa el schema del contrato (o una config guardada invalida) es un defecto del
 * servidor: se responde 500 generico. Un `ZodError` crudo llegaria al errorHandler como un 422 con el detalle
 * de campos (y de datos), que NO corresponde a un visitante anonimo.
 */
class PublicContractError extends Error {
  constructor(what: string) {
    super(`El contenido publicado no cumple el contrato publico (${what})`);
    this.name = "PublicContractError";
  }
}

function checked<T>(what: string, build: () => T): T {
  try {
    return build();
  } catch {
    throw new PublicContractError(what);
  }
}

interface SiteContext {
  config: TenantSite;
  version: number;
  publishedAt: Date;
  domain: string | null;
  legalName: string | null;
  brokerLicense: string | null;
  features: FeatureSet;
  /** Idiomas EFECTIVOS: sin la feature `i18n` solo el principal. */
  locales: SiteLocales;
}

export type ListingLookup =
  { kind: "ok"; listing: PublicListingDetailDto } | { kind: "not_found" } | { kind: "gone" };

const SPANISH_ORDER = new Intl.Collator("es", { sensitivity: "base" });

/** Principal primero y despues el orden de `LOCALES` (estable). */
function orderAlternates<T extends { locale: Locale }>(items: readonly T[], main: Locale): T[] {
  const rank = (locale: Locale): number =>
    locale === main ? -1 : (LOCALES as readonly string[]).indexOf(locale);
  return [...items].sort((a, b) => rank(a.locale) - rank(b.locale));
}

export function createPublicSiteService(deps: PublicSiteServiceDeps) {
  const { sites, listings, features } = deps;

  /**
   * Config PUBLICADA del tenant del contexto (el `tenantId` sale del contexto de la transaccion, que fijo la
   * firma HMAC verificada). Sin config publicada el sitio no existe todavia: 404, igual que cualquier recurso
   * ausente (el visitante no distingue "sin publicar" de "no existe").
   */
  async function loadSite(): Promise<SiteContext> {
    const row = await sites.findPublished();
    if (!row) throw notFound();
    const parsed = TenantSiteSchema.safeParse(row.config);
    if (!parsed.success) throw new PublicContractError("configuracion del sitio");
    const enabled = await features.enabledFeatures(requireTenantId());
    return {
      config: parsed.data,
      version: row.version,
      publishedAt: row.publishedAt,
      domain: row.domain,
      legalName: row.legalName,
      brokerLicense: row.brokerLicense,
      features: enabled,
      locales: effectiveLocales(parsed.data.locales, enabled),
    };
  }

  interface LocalityRefs {
    refs: Map<string, PublicRef>;
    idBySlug: Map<string, string>;
    provinceNames: Map<string, string>;
  }
  /** Una consulta por request: se recuerda por la transaccion del contexto (cada request abre la suya). */
  const localityCache = new WeakMap<object, Promise<LocalityRefs>>();

  /** Nombre y slug PUBLICO (unico por tenant) de cada localidad con publicaciones activas. */
  function localityRefs(): Promise<LocalityRefs> {
    const key = requireContext().transaction;
    let pending = localityCache.get(key);
    if (!pending) {
      pending = loadLocalityRefs();
      localityCache.set(key, pending);
    }
    return pending;
  }

  async function loadLocalityRefs(): Promise<LocalityRefs> {
    const active = await listings.activeLocalities();
    const slugs = assignPublicLocalitySlugs(active);
    const refs = new Map<string, PublicRef>();
    const idBySlug = new Map<string, string>();
    const provinceNames = new Map<string, string>();
    for (const locality of active) {
      const slug = slugs.get(locality.localityId)!;
      refs.set(locality.localityId, { name: locality.name, slug });
      idBySlug.set(slug, locality.localityId);
      provinceNames.set(locality.localityId, locality.provinceName);
    }
    return { refs, idBySlug, provinceNames };
  }

  const mapperContext = (
    site: SiteContext,
    locale: Locale,
    refs: Map<string, PublicRef>,
  ): MapperContext => ({
    locale,
    defaultLocale: site.locales.default,
    localities: refs,
    locationKey: deps.locationKey,
    tenantId: requireTenantId(),
  });

  /** Filtro de la base a partir de la query validada; `null` si ya se sabe que no hay resultados. */
  function toFilter(
    query: PublicListingsQuery | PublicMapQuery,
    site: SiteContext,
    idBySlug: ReadonlyMap<string, string>,
  ): PublicListingFilter | null {
    const locale = query.locale ?? site.locales.default;
    // Idioma no habilitado (o sin la feature i18n): el sitio no tiene paginas en ese idioma.
    if (!site.locales.enabled.includes(locale)) return null;
    let localityId: string | undefined;
    if (query.locality !== undefined) {
      localityId = idBySlug.get(query.locality);
      // Un slug desconocido da 0 resultados, no un error (contrato de `ListingFiltersSchema`).
      if (localityId === undefined) return null;
    }
    return {
      locale,
      defaultLocale: site.locales.default,
      operation: query.operation,
      propertyType: query.propertyType,
      localityId,
      neighborhood: query.neighborhood,
      currency: query.currency,
      priceMin: query.priceMin,
      priceMax: query.priceMax,
      rooms: query.rooms,
      bedrooms: query.bedrooms,
      amenities: query.amenities,
      bathrooms: query.bathrooms,
      totalM2Min: query.totalM2Min,
      expensesMax: query.expensesMax,
      financing: query.financing,
      featured: "featured" in query ? query.featured : undefined,
    };
  }

  /**
   * D41: ventana de `popular` en dias de `Tenant.timezone`: los ultimos `POPULARITY_WINDOW_DAYS` incluido hoy. Los dias sin
   * marcador de resumen (hasta el tope `MAX_LIVE_OPEN_DAYS`) se agregan en vivo, igual que el panel (paridad).
   */
  async function popularityWindow() {
    const source = deps.popularity;
    if (!source) return undefined;
    const timeZone = await listings.tenantTimeZone();
    const to = toDayKey(source.clock.now(), timeZone);
    const from = addDays(to, -(POPULARITY_WINDOW_DAYS - 1));
    const live = await source.openWindows(requireTenantId(), { from, to }, timeZone);
    return { from, to, open: live.windows };
  }

  return {
    /** `GET /public/site`: sin dominio propio no hay sitio que servir (RT-18): 404. */
    async getSite(): Promise<PublicSiteDto> {
      const site = await loadSite();
      if (!site.domain) throw notFound();
      const { domain } = site;
      return checked("sitio", () =>
        PublicSiteDtoSchema.parse(
          toPublicSiteDto(site.config, {
            version: site.version,
            canonicalHost: domain,
            features: site.features,
            legalName: site.legalName,
            brokerLicense: site.brokerLicense,
          }),
        ),
      );
    },

    /** `GET /public/listings`. */
    async listListings(query: PublicListingsQuery): Promise<PublicListingsPageDto> {
      const site = await loadSite();
      const { refs, idBySlug } = await localityRefs();
      const filter = toFilter(query, site, idBySlug);
      const empty = {
        items: [] as PublicListingCardDto[],
        page: query.page,
        pageSize: query.pageSize,
        total: 0,
        totalPages: 0,
      };
      if (!filter) return empty;
      const { rows, total } = await listings.searchCards(filter, {
        sort: query.sort,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
        // Con `ids` (notas del blog) el repositorio ignora la popularidad: no se calcula la ventana.
        popularity: query.sort === "popular" && !filter.ids ? await popularityWindow() : undefined,
      });
      const ctx = mapperContext(site, filter.locale, refs);
      return checked("listado", () => ({
        items: rows.map((row) => toCardDto(row, ctx)),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      }));
    },

    /** `GET /public/listings/map`. */
    async listMap(query: PublicMapQuery): Promise<PublicMapDto> {
      const site = await loadSite();
      const { refs, idBySlug } = await localityRefs();
      const filter = toFilter(query, site, idBySlug);
      if (!filter) return { points: [], truncated: false };
      // Se pide uno mas que el tope para saber si hubo mas puntos.
      const rows = await listings.searchMapPoints(filter, MAP_POINTS_MAX + 1);
      const ctx = mapperContext(site, filter.locale, refs);
      return checked("mapa", () => ({
        points: rows.slice(0, MAP_POINTS_MAX).map((row) => toMapPointDto(row, ctx)),
        truncated: rows.length > MAP_POINTS_MAX,
      }));
    },

    /**
     * `GET /public/listings/:locale/:slug` (D1.3, FUN-05). 200 solo si esta `published` con traduccion publica
     * en ese idioma; 410 solo si es una `closed` que SI estaba publica en ese idioma; todo lo demas (pausada,
     * borrador, sin traduccion aprobada, idioma no habilitado, slug inexistente, de otro tenant) es 404 y no
     * se distingue.
     */
    async getListing(params: PublicListingParams): Promise<ListingLookup> {
      const site = await loadSite();
      const found = await listings.findByUrl(params.locale, params.slug);
      if (!found) return { kind: "not_found" };
      const translations = await listings.translations(found.id);
      const access = resolvePublicListingAccess(
        found.status,
        translations,
        params.locale,
        site.locales,
      );
      if (access.access === "gone") return { kind: "gone" };
      if (access.access !== "ok" || !access.translation) return { kind: "not_found" };

      const row = await listings.detail(found.id);
      if (!row) return { kind: "not_found" };
      const media = await listings.media(row.propertyId);
      const amenities = await listings.amenities(row.propertyId);
      const rooms = await listings.rooms(row.propertyId);
      const { refs } = await localityRefs();
      const translation = access.translation;
      const alternates = orderAlternates(
        publicTranslations(translations, site.locales).map((t) => ({
          locale: t.locale,
          slug: t.slug,
        })),
        site.locales.default,
      );
      const ctx = mapperContext(site, params.locale, refs);
      return {
        kind: "ok",
        listing: checked("detalle", () =>
          toDetailDto(
            {
              row,
              slug: translation.slug,
              title: translation.title,
              description: translation.description,
              media,
              amenities,
              rooms,
              alternates,
            },
            ctx,
          ),
        ),
      };
    },

    /** `GET /public/locations`: solo ubicaciones con publicaciones activas y traduccion publica en ese idioma. */
    /** `GET /public/amenities`: comodidades usadas por las publicaciones publicas del tenant, por nombre. */
    async listAmenities(query: PublicAmenitiesQuery): Promise<PublicAmenitiesDto> {
      const site = await loadSite();
      const locale = query.locale ?? site.locales.default;
      if (!site.locales.enabled.includes(locale)) return { amenities: [] };
      const rows = await listings.usedAmenities({ locale, defaultLocale: site.locales.default });
      return checked("comodidades", () =>
        PublicAmenitiesDtoSchema.parse({
          amenities: rows
            .map(({ name, slug }) => ({ name, slug }))
            .sort((a, b) => SPANISH_ORDER.compare(a.name, b.name) || a.slug.localeCompare(b.slug)),
        }),
      );
    },

    async listLocations(query: PublicLocationsQuery): Promise<PublicLocationsDto> {
      const site = await loadSite();
      const locale = query.locale ?? site.locales.default;
      if (!site.locales.enabled.includes(locale)) return { localities: [] };
      const counts = await listings.locationCounts({
        locale,
        defaultLocale: site.locales.default,
        operation: query.operation,
      });
      const { refs, provinceNames } = await localityRefs();
      const byLocality = new Map<
        string,
        { count: number; neighborhoods: Array<{ name: string; slug: string; count: number }> }
      >();
      for (const row of counts) {
        const entry = byLocality.get(row.localityId) ?? { count: 0, neighborhoods: [] };
        entry.count += row.count;
        if (row.neighborhoodName !== null && row.neighborhoodSlug !== null) {
          entry.neighborhoods.push({
            name: row.neighborhoodName,
            slug: row.neighborhoodSlug,
            count: row.count,
          });
        }
        byLocality.set(row.localityId, entry);
      }
      return checked("ubicaciones", () =>
        PublicLocationsDtoSchema.parse({
          localities: [...byLocality.entries()]
            .flatMap(([localityId, entry]) => {
              const ref = refs.get(localityId);
              return ref && entry.count > 0
                ? [
                    {
                      name: ref.name,
                      slug: ref.slug,
                      provinceName: provinceNames.get(localityId) ?? "",
                      count: entry.count,
                      neighborhoods: entry.neighborhoods.sort((a, b) =>
                        SPANISH_ORDER.compare(a.name, b.name),
                      ),
                    },
                  ]
                : [];
            })
            .sort((a, b) => SPANISH_ORDER.compare(a.name, b.name)),
        }),
      );
    },

    /** `GET /public/sitemap`: publicadas con al menos una traduccion publica (FUN-05, FUN-07). */
    async getSitemap(): Promise<SitemapDto> {
      const site = await loadSite();
      const rows = await listings.sitemapRows();
      const byListing = new Map<
        string,
        {
          operation: (typeof rows)[number]["operation"];
          updatedAt: Date;
          translations: Array<TranslationRef & { slug: string }>;
        }
      >();
      for (const row of rows) {
        const entry = byListing.get(row.id) ?? {
          operation: row.operation,
          updatedAt: row.updatedAt,
          translations: [],
        };
        entry.translations.push({
          locale: row.locale,
          status: row.status,
          slug: row.slug,
          title: row.title,
        });
        byListing.set(row.id, entry);
      }
      const entries = [...byListing.values()].flatMap((entry) => {
        const alternates = orderAlternates(
          publicTranslations(entry.translations, site.locales).map((t) => ({
            locale: t.locale,
            slug: t.slug,
          })),
          site.locales.default,
        );
        return alternates.length === 0
          ? []
          : [
              {
                operation: entry.operation,
                updatedAt: entry.updatedAt.toISOString(),
                alternates,
              },
            ];
      });
      // Notas del blog (M7-02): solo con la feature `blog` activa (D1.2); sin ella la clave no se manda.
      const posts =
        deps.posts && hasFeature(site.features, "blog")
          ? await buildSitemapPosts(await deps.posts.sitemapRows(), site.locales)
          : undefined;
      return checked("sitemap", () =>
        SitemapDtoSchema.parse({
          locales: site.locales,
          siteUpdatedAt: site.publishedAt.toISOString(),
          listings: entries,
          ...(posts ? { posts } : {}),
        }),
      );
    },
  };
}

export type PublicSiteService = ReturnType<typeof createPublicSiteService>;
