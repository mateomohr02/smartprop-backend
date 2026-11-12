import {
  CreateNeighborhoodSchema,
  LocationSearchQuerySchema,
  type CreateNeighborhoodInput,
  type LocationSearchQuery,
} from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { createCatalogRepository } from "../../db/repositories/catalog.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { type CatalogConfig, CATALOG_SCOPES, resolveCatalogConfig } from "./catalog.config.js";
import { sessionRateLimits, validateQuery } from "./catalog.http.js";
import { createCatalogService } from "./catalog.service.js";

export interface CatalogModuleDeps {
  /** Conexion del rol `app` (las consultas corren en la transaccion del contexto del request). */
  sequelize: Sequelize;
  clock: Clock;
  limiter: RateLimiter;
  config?: Partial<CatalogConfig>;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/**
 * Catalogo global (D9, D10: todos los roles). Superficie `panel`: `Cache-Control: private, no-store` lo
 * pone el registro. Las busquedas y el alta limitan por tenant y por usuario de la sesion.
 */
export function registerCatalogRoutes(registry: RouteRegistry, deps: CatalogModuleDeps): void {
  const config = resolveCatalogConfig(deps.config);
  const service = createCatalogService({
    repository: createCatalogRepository(deps.sequelize),
    clock: deps.clock,
    config,
  });

  registry
    .defineRoute({
      method: "get",
      path: "/api/v1/catalog/locations",
      surface: "panel",
      lists: "Neighborhood",
      middlewares: [
        validateQuery(LocationSearchQuerySchema),
        ...sessionRateLimits(
          deps.limiter,
          {
            tenant: {
              scope: CATALOG_SCOPES.searchTenant,
              limit: config.searchPerTenantPerMinute,
              windowMs: MINUTE_MS,
            },
            user: {
              scope: CATALOG_SCOPES.searchUser,
              limit: config.searchPerUserPerMinute,
              windowMs: MINUTE_MS,
            },
          },
          true,
        ),
      ],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.search(res.locals.query as LocationSearchQuery));
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/catalog/neighborhoods",
      surface: "panel",
      body: CreateNeighborhoodSchema,
      middlewares: sessionRateLimits(
        deps.limiter,
        {
          tenant: {
            scope: CATALOG_SCOPES.createTenant,
            limit: config.createPerTenantPerHour,
            windowMs: HOUR_MS,
          },
          user: {
            scope: CATALOG_SCOPES.createUser,
            limit: config.createPerUserPerHour,
            windowMs: HOUR_MS,
          },
        },
        false,
      ),
      handler: catchAsync(async (req, res) => {
        const result = await service.createNeighborhood(
          requireSession(res),
          req.body as CreateNeighborhoodInput,
        );
        if (result.created) {
          sendResponse(res, 201, result.body, "Barrio creado. Queda en revisión.");
        } else {
          sendResponse(res, 200, result.body);
        }
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/catalog/property-types",
      surface: "panel",
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.listPropertyTypes());
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/catalog/amenities",
      surface: "panel",
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.listAmenities());
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/catalog/room-types",
      surface: "panel",
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.listRoomTypes());
      }),
    });
}
