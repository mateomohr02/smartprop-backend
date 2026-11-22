import {
  CreateListingSchema,
  ListingListQuerySchema,
  ListingTransitionSchema,
  UpdateListingSchema,
  type CreateListingInput,
  type ListingListQuery,
  type ListingTransition,
  type UpdateListingInput,
} from "@smartprop/shared";
import type { Request, RequestHandler } from "express";
import type { Sequelize } from "sequelize";
import { createListingRepository } from "../../db/repositories/listing.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { sessionRateLimits, validateQuery } from "../catalog/catalog.http.js";
import { createMediaUrls } from "../property/property.media-urls.js";
import {
  INVENTORY_SCOPES,
  resolveInventoryConfig,
  type InventoryConfig,
} from "./listing.config.js";
import { translateDbError } from "./listing.errors.js";
import { resolveMetricsConfig, type MetricsConfig } from "../metrics/metrics.config.js";
import { createOpenWindowsResolver } from "../metrics/metrics.open-windows.js";
import { createListingService } from "./listing.service.js";

/** Scopes de los contadores de lectura del listado de publicaciones (por inmobiliaria y por usuario de la sesion). */
export const LISTING_READ_SCOPES = {
  tenant: "listings-read:tenant",
  user: "listings-read:user",
} as const;

export interface ListingModuleDeps {
  /** Conexion del rol `app` (las consultas corren en la transaccion del contexto del request). */
  sequelize: Sequelize;
  clock: Clock;
  limiter: RateLimiter;
  config?: Partial<InventoryConfig> | undefined;
  /** Limites de lectura de sesion del listado (los mismos valores que `/metrics/*`: `readPer*PerMinute`). */
  readLimits?: Partial<MetricsConfig> | undefined;
}

const MINUTE_MS = 60_000;

/** Limite de escritura por inmobiliaria y por usuario de la SESION (nunca del body). */
export function inventoryWriteLimits(
  limiter: RateLimiter,
  config: InventoryConfig,
): RequestHandler[] {
  return sessionRateLimits(
    limiter,
    {
      tenant: {
        scope: INVENTORY_SCOPES.writeTenant,
        limit: config.writePerTenantPerMinute,
        windowMs: MINUTE_MS,
      },
      user: {
        scope: INVENTORY_SCOPES.writeUser,
        limit: config.writePerUserPerMinute,
        windowMs: MINUTE_MS,
      },
    },
    false,
  );
}

/**
 * Publicaciones (D12, D10, L02). Superficie `panel`: `Cache-Control: private, no-store` lo pone el registro.
 * Todos los roles cargan y editan; cerrar y eliminar solo owner/admin (D10). La ruta de transicion admite a
 * los tres roles y el servicio decide por destino (`checkTransition`): el agente puede publicar, pausar y
 * reactivar, pero cerrar es 403.
 */
export function registerListingRoutes(registry: RouteRegistry, deps: ListingModuleDeps): void {
  const config = resolveInventoryConfig(deps.config);
  const service = createListingService({
    repository: createListingRepository(deps.sequelize),
    clock: deps.clock,
    mediaUrls: createMediaUrls(config.mediaCloudName),
    openWindows: createOpenWindowsResolver({ sequelize: deps.sequelize, clock: deps.clock }),
  });
  const writeLimits = inventoryWriteLimits(deps.limiter, config);
  // El listado agrega visitas EN VIVO del crudo: mismos limites de lectura por inmobiliaria y por usuario que `/metrics/*`
  // (contadores propios: un panel que recarga el listado no gasta el presupuesto de las metricas, ni al reves).
  const metrics = resolveMetricsConfig(deps.readLimits);
  const readLimits = sessionRateLimits(
    deps.limiter,
    {
      tenant: {
        scope: LISTING_READ_SCOPES.tenant,
        limit: metrics.readPerTenantPerMinute,
        windowMs: MINUTE_MS,
      },
      user: {
        scope: LISTING_READ_SCOPES.user,
        limit: metrics.readPerUserPerMinute,
        windowMs: MINUTE_MS,
      },
    },
    true,
  );
  const id = (req: Request): string => String(req.params.id);

  registry
    .defineRoute({
      method: "get",
      path: "/api/v1/listings",
      surface: "panel",
      lists: "Listing",
      middlewares: [...readLimits, validateQuery(ListingListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.list(res.locals.query as ListingListQuery));
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/listings",
      surface: "panel",
      body: CreateListingSchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        const created = await service
          .create(requireSession(res), req.body as CreateListingInput)
          .catch(translateDbError);
        sendResponse(res, 201, created, "Borrador creado.");
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/listings/:id",
      surface: "panel",
      resource: { param: "id", model: "Listing" },
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await service.get(id(req)));
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/listings/:id",
      surface: "panel",
      resource: { param: "id", model: "Listing" },
      body: UpdateListingSchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        const updated = await service
          .update(requireSession(res), id(req), req.body as UpdateListingInput)
          .catch(translateDbError);
        sendResponse(res, 200, updated);
      }),
    })
    .defineRoute({
      method: "delete",
      path: "/api/v1/listings/:id",
      surface: "panel",
      roles: ["owner", "admin"],
      resource: { param: "id", model: "Listing" },
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        await service.remove(requireSession(res), id(req)).catch(translateDbError);
        sendResponse(res, 200, null, "Borrador eliminado.");
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/listings/:id/transition",
      surface: "panel",
      resource: { param: "id", model: "Listing" },
      body: ListingTransitionSchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        const result = await service
          .transition(requireSession(res), id(req), req.body as ListingTransition)
          .catch(translateDbError);
        sendResponse(res, 200, result);
      }),
    });
}
