import {
  PUBLIC_RESOURCE_TAGS,
  PublicPostsQuerySchema,
  type PublicPostsQuery,
} from "@smartprop/shared";
import type { Response } from "express";
import type { Sequelize } from "sequelize";
import { createPublicListingRepository } from "../../db/repositories/public-listing.repository.js";
import { createPublicPostRepository } from "../../db/repositories/public-post.repository.js";
import { createTenantSiteRepository } from "../../db/repositories/tenant-site.repository.js";
import { notFound } from "../../shared/http/errors.js";
import type { RouteRateLimit, RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { validateQuery } from "../catalog/catalog.http.js";
import {
  CACHE_TAGS_HEADER,
  PUBLIC_SITE_HEAVY_IP_SCOPE,
  PUBLIC_SITE_IP_SCOPE,
  denyAllSiteFeatures,
  resolvePublicSiteConfig,
  type PublicSiteConfig,
  type SiteFeatureSource,
} from "../public-site/public-site.config.js";
import { PublicPostParamsSchema, createPublicPostService } from "./blog.public.service.js";

export interface PublicPostModuleDeps {
  /** Conexion del rol `app` (las consultas corren en la transaccion de tenant que abre la cadena publica). */
  sequelize: Sequelize;
  /** Secreto de la grilla de la ubicacion aproximada de las tarjetas de publicaciones (`PUBLIC_LOCATION_SECRET`). */
  locationKey: Buffer | string;
  /** Features del tenant (plan + add-ons). Por defecto falla cerrado hasta M8. */
  features?: SiteFeatureSource | undefined;
  config?: Partial<PublicSiteConfig> | undefined;
}

const MINUTE_MS = 60_000;

/** Tags de lo que se devolvio. Siempre del tenant del CONTEXTO (el de la firma), nunca del request. */
function setCacheTags(res: Response, tags: readonly string[]): void {
  res.setHeader(CACHE_TAGS_HEADER, tags.join(","));
}

/**
 * Rutas publicas del blog (M7-02) que llama el SERVIDOR del sitio de cada inmobiliaria (superficie `public`). Misma cadena
 * de L01 que el resto de `/public/*`: rate limit por IP -> firma HMAC (el unico origen del tenant) -> rate limit por tenant
 * -> `validateTenant` -> transaccion de tenant. Respuestas `Cache-Control: private, no-store` (lo pone el registro; el
 * cache lo maneja el ISR del sitio con los tags).
 *
 * 404 `NOT_FOUND` identico para: inexistente, de otro tenant, borrador, archivada, sin traduccion publica en ese idioma,
 * idioma no habilitado, slug mal formado y feature `blog` apagada. El 404 se etiqueta con `tenant:<id>:posts` (lo
 * invalida cualquier cambio de notas) para que un 404 cacheado se refresque al publicar.
 */
export function registerPublicPostRoutes(
  registry: RouteRegistry,
  deps: PublicPostModuleDeps,
): void {
  const config = resolvePublicSiteConfig(deps.config);
  const service = createPublicPostService({
    sites: createTenantSiteRepository(),
    posts: createPublicPostRepository(deps.sequelize),
    listings: createPublicListingRepository(deps.sequelize),
    features: deps.features ?? denyAllSiteFeatures,
    locationKey: deps.locationKey,
  });
  const light = {
    surface: "public",
    method: "get",
    rateLimit: {
      scope: PUBLIC_SITE_IP_SCOPE,
      limit: config.ipPerMinute,
      windowMs: MINUTE_MS,
    } satisfies RouteRateLimit,
    tenantRateLimit: { limit: config.tenantPerMinute, windowMs: MINUTE_MS },
  } as const;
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

  registry
    .defineRoute({
      ...heavy,
      path: "/api/v1/public/posts",
      middlewares: [validateQuery(PublicPostsQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        const page = await service.list(res.locals.query as PublicPostsQuery);
        setCacheTags(res, PUBLIC_RESOURCE_TAGS.posts(requireTenantId()));
        sendResponse(res, 200, page);
      }),
    })
    .defineRoute({
      ...light,
      path: "/api/v1/public/posts/:locale/:slug",
      handler: catchAsync(async (req, res) => {
        const tenantId = requireTenantId();
        const errorTags = PUBLIC_RESOURCE_TAGS.posts(tenantId);
        // Locale o slug mal formados no son un error de validacion: no existe tal nota (404 igual al resto).
        const params = PublicPostParamsSchema.safeParse(req.params);
        if (!params.success) {
          setCacheTags(res, errorTags);
          throw notFound();
        }
        const result = await service.getPost(params.data);
        if (result.kind === "ok") {
          // El detalle lleva el tag de la nota y el de las publicaciones (sus tarjetas) y tambien el de la lista (alternates
          // y listado de notas): un cambio de cualquiera de las tres cosas lo invalida.
          setCacheTags(res, [
            ...PUBLIC_RESOURCE_TAGS.posts(tenantId),
            ...PUBLIC_RESOURCE_TAGS.postDetail(tenantId, result.post.id),
          ]);
          sendResponse(res, 200, result.post);
          return;
        }
        setCacheTags(res, errorTags);
        throw notFound();
      }),
    });
}
