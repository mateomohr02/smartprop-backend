import {
  PUBLIC_RESOURCE_TAGS,
  PublicAmenitiesQuerySchema,
  PublicListingParamsSchema,
  PublicListingsQuerySchema,
  PublicLocationsQuerySchema,
  PublicMapQuerySchema,
  type PublicAmenitiesQuery,
  type PublicListingsQuery,
  type PublicLocationsQuery,
  type PublicMapQuery,
} from "@smartprop/shared";
import type { Response } from "express";
import type { Sequelize } from "sequelize";
import { createPublicListingRepository } from "../../db/repositories/public-listing.repository.js";
import { createPublicPostRepository } from "../../db/repositories/public-post.repository.js";
import { createTenantSiteRepository } from "../../db/repositories/tenant-site.repository.js";
import { SystemClock, type Clock } from "../../shared/clock/index.js";
import { CodedError, notFound } from "../../shared/http/errors.js";
import type { RouteRegistry, RouteRateLimit } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { validateQuery } from "../catalog/catalog.http.js";
import { createOpenWindowsResolver } from "../metrics/metrics.open-windows.js";
import {
  CACHE_TAGS_HEADER,
  PUBLIC_SITE_HEAVY_IP_SCOPE,
  PUBLIC_SITE_IP_SCOPE,
  denyAllSiteFeatures,
  resolvePublicSiteConfig,
  type PublicSiteConfig,
  type SiteFeatureSource,
} from "./public-site.config.js";
import { createPublicSiteService } from "./public-site.service.js";

export interface PublicSiteModuleDeps {
  /** Conexion del rol `app` (las consultas corren en la transaccion de tenant que abre la cadena publica). */
  sequelize: Sequelize;
  /** Secreto de la grilla de la ubicacion aproximada (`PUBLIC_LOCATION_SECRET`). */
  locationKey: Buffer | string;
  /** Features del tenant (plan + add-ons). Por defecto falla cerrado hasta M8. */
  features?: SiteFeatureSource | undefined;
  config?: Partial<PublicSiteConfig> | undefined;
  /** Reloj inyectado (D41: dias de la ventana de popularidad). Por defecto el del sistema. */
  clock?: Clock | undefined;
}

const MINUTE_MS = 60_000;

/** 410 de una publicacion cerrada: sin motivo ni sugerencias (decision del alumno, S4). */
const listingGone = (): CodedError =>
  new CodedError("La publicacion ya no esta disponible", 410, "LISTING_GONE");

/** Tags de lo que se devolvio. Siempre del tenant del CONTEXTO (el de la firma), nunca del request. */
function setCacheTags(res: Response, tags: readonly string[]): void {
  res.setHeader(CACHE_TAGS_HEADER, tags.join(","));
}

/**
 * Rutas publicas de lectura que llama el SERVIDOR del sitio de cada inmobiliaria (superficie `public`,
 * arquitectura.md "Contratos de la API"). Cadena de L01 que arma el registro: rate limit por IP -> firma
 * HMAC (`validateSiteSignature`, el unico origen del tenant) -> rate limit por tenant -> `validateTenant`
 * (503 si el sitio esta suspendido) -> transaccion de tenant (`SET LOCAL app.tenant_id`). Los handlers no
 * leen el tenant de la query, la URL ni los headers: `requireTenantId()` lo toma del contexto.
 *
 * Respuestas de recursos ausentes: 404 `NOT_FOUND` identico exista o no el recurso (otro tenant, pausada,
 * borrador, sin traduccion publica); 410 `LISTING_GONE` solo para una cerrada que estaba publica en ese idioma.
 *
 * Sobre el rate limit: falla CERRADO (por defecto). El diseño no justifica abrirlo: estas lecturas ya
 * dependen de la misma base que guarda los contadores (si cae el almacen, la transaccion de la ruta tampoco
 * funcionaria) y el sitio las cachea con ISR, asi que un 5xx puntual no se ve en la pagina servida.
 */
export function registerPublicSiteRoutes(
  registry: RouteRegistry,
  deps: PublicSiteModuleDeps,
): void {
  const config = resolvePublicSiteConfig(deps.config);
  const clock = deps.clock ?? new SystemClock();
  const service = createPublicSiteService({
    popularity: {
      clock,
      openWindows: createOpenWindowsResolver({ sequelize: deps.sequelize, clock }),
    },
    sites: createTenantSiteRepository(),
    listings: createPublicListingRepository(deps.sequelize),
    features: deps.features ?? denyAllSiteFeatures,
    locationKey: deps.locationKey,
    posts: createPublicPostRepository(deps.sequelize),
  });
  const rateLimit: RouteRateLimit = {
    scope: PUBLIC_SITE_IP_SCOPE,
    limit: config.ipPerMinute,
    windowMs: MINUTE_MS,
  };
  const tenantRateLimit = { limit: config.tenantPerMinute, windowMs: MINUTE_MS };
  const common = { surface: "public", method: "get", rateLimit, tenantRateLimit } as const;
  // Listado, mapa y sitemap: presupuesto propio y mas estricto (el registro arma el contador por tenant
  // con el scope de la capa por IP, asi que no comparten contador con las rutas livianas).
  const heavy = {
    surface: "public",
    method: "get",
    rateLimit: {
      scope: PUBLIC_SITE_HEAVY_IP_SCOPE,
      limit: config.heavyIpPerMinute,
      windowMs: MINUTE_MS,
    } satisfies RouteRateLimit,
    tenantRateLimit: { limit: config.heavyTenantPerMinute, windowMs: MINUTE_MS },
  } as const;
  const query = <T>(res: Response): T => res.locals.query as T;

  registry
    .defineRoute({
      ...common,
      path: "/api/v1/public/site",
      handler: catchAsync(async (_req, res) => {
        const site = await service.getSite();
        setCacheTags(res, PUBLIC_RESOURCE_TAGS.site(requireTenantId()));
        sendResponse(res, 200, site);
      }),
    })
    .defineRoute({
      ...heavy,
      path: "/api/v1/public/listings",
      middlewares: [validateQuery(PublicListingsQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        const page = await service.listListings(query<PublicListingsQuery>(res));
        setCacheTags(res, PUBLIC_RESOURCE_TAGS.listings(requireTenantId()));
        sendResponse(res, 200, page);
      }),
    })
    .defineRoute({
      ...heavy,
      path: "/api/v1/public/listings/map",
      middlewares: [validateQuery(PublicMapQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        const map = await service.listMap(query<PublicMapQuery>(res));
        setCacheTags(res, PUBLIC_RESOURCE_TAGS.map(requireTenantId()));
        sendResponse(res, 200, map);
      }),
    })
    .defineRoute({
      ...common,
      path: "/api/v1/public/listings/:locale/:slug",
      handler: catchAsync(async (req, res) => {
        const tenantId = requireTenantId();
        // Un 404/410 cacheado debe invalidarse cuando cambian las publicaciones del tenant (L08): se
        // etiqueta con el tag del listado, que el worker invalida en cada cambio.
        const errorTags = PUBLIC_RESOURCE_TAGS.listings(tenantId);
        // Locale o slug mal formados no son un error de validacion: no existe tal publicacion (404 igual al resto).
        const params = PublicListingParamsSchema.safeParse(req.params);
        if (!params.success) {
          setCacheTags(res, errorTags);
          throw notFound();
        }
        const result = await service.getListing(params.data);
        if (result.kind === "ok") {
          setCacheTags(res, PUBLIC_RESOURCE_TAGS.listingDetail(result.listing.id));
          sendResponse(res, 200, result.listing);
          return;
        }
        setCacheTags(res, errorTags);
        throw result.kind === "gone" ? listingGone() : notFound();
      }),
    })
    .defineRoute({
      ...common,
      path: "/api/v1/public/amenities",
      middlewares: [validateQuery(PublicAmenitiesQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        const amenities = await service.listAmenities(query<PublicAmenitiesQuery>(res));
        // Cambian cuando cambian las publicaciones o los inmuebles del tenant: el mismo tag que el listado (L08).
        setCacheTags(res, PUBLIC_RESOURCE_TAGS.listings(requireTenantId()));
        sendResponse(res, 200, amenities);
      }),
    })
    .defineRoute({
      ...common,
      path: "/api/v1/public/locations",
      middlewares: [validateQuery(PublicLocationsQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        const locations = await service.listLocations(query<PublicLocationsQuery>(res));
        setCacheTags(res, PUBLIC_RESOURCE_TAGS.locations(requireTenantId()));
        sendResponse(res, 200, locations);
      }),
    })
    .defineRoute({
      ...heavy,
      path: "/api/v1/public/sitemap",
      handler: catchAsync(async (_req, res) => {
        const sitemap = await service.getSitemap();
        setCacheTags(res, PUBLIC_RESOURCE_TAGS.sitemap(requireTenantId()));
        sendResponse(res, 200, sitemap);
      }),
    });
}
