import {
  CreatePropertySchema,
  DuplicatePropertySchema,
  PropertyListQuerySchema,
  UpdatePropertySchema,
  type CreatePropertyInput,
  type DuplicatePropertyInput,
  type PropertyListQuery,
  type UpdatePropertyInput,
} from "@smartprop/shared";
import type { Request } from "express";
import { createListingRepository } from "../../db/repositories/listing.repository.js";
import { createPropertyRepository } from "../../db/repositories/property.repository.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { validateQuery } from "../catalog/catalog.http.js";
import { resolveInventoryConfig } from "../listing/listing.config.js";
import { translateDbError } from "../listing/listing.errors.js";
import { inventoryWriteLimits, type ListingModuleDeps } from "../listing/listing.routes.js";
import { createListingService } from "../listing/listing.service.js";
import { createOpenWindowsResolver } from "../metrics/metrics.open-windows.js";
import { createMediaUrls } from "./property.media-urls.js";
import { createPropertyService } from "./property.service.js";

export type PropertyModuleDeps = ListingModuleDeps;

/**
 * Inmuebles (D12, D10). Superficie `panel`: `Cache-Control: private, no-store` lo pone el registro. Todos los
 * roles cargan y editan; eliminar solo owner/admin. Los medios (`/properties/:id/media*`) son de M3-04.
 */
export function registerPropertyRoutes(registry: RouteRegistry, deps: PropertyModuleDeps): void {
  const config = resolveInventoryConfig(deps.config);
  const mediaUrls = createMediaUrls(config.mediaCloudName);
  const service = createPropertyService({
    repository: createPropertyRepository(deps.sequelize),
    listings: createListingService({
      repository: createListingRepository(deps.sequelize),
      clock: deps.clock,
      mediaUrls,
      openWindows: createOpenWindowsResolver({ sequelize: deps.sequelize, clock: deps.clock }),
    }),
    clock: deps.clock,
    mediaUrls,
  });
  const writeLimits = inventoryWriteLimits(deps.limiter, config);
  const id = (req: Request): string => String(req.params.id);

  registry
    .defineRoute({
      method: "get",
      path: "/api/v1/properties",
      surface: "panel",
      lists: "Property",
      middlewares: [validateQuery(PropertyListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.list(res.locals.query as PropertyListQuery));
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/properties",
      surface: "panel",
      body: CreatePropertySchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        const created = await service
          .create(requireSession(res), req.body as CreatePropertyInput)
          .catch(translateDbError);
        sendResponse(res, 201, created, "Inmueble creado.");
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/properties/:id",
      surface: "panel",
      resource: { param: "id", model: "Property" },
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await service.get(id(req)));
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/properties/:id",
      surface: "panel",
      resource: { param: "id", model: "Property" },
      body: UpdatePropertySchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        const updated = await service
          .update(requireSession(res), id(req), req.body as UpdatePropertyInput)
          .catch(translateDbError);
        sendResponse(res, 200, updated);
      }),
    })
    .defineRoute({
      method: "delete",
      path: "/api/v1/properties/:id",
      surface: "panel",
      roles: ["owner", "admin"],
      resource: { param: "id", model: "Property" },
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        await service.remove(requireSession(res), id(req)).catch(translateDbError);
        sendResponse(res, 200, null, "Inmueble eliminado.");
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/properties/:id/duplicate",
      surface: "panel",
      resource: { param: "id", model: "Property" },
      body: DuplicatePropertySchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        const copy = await service
          .duplicate(requireSession(res), id(req), req.body as DuplicatePropertyInput)
          .catch(translateDbError);
        sendResponse(res, 201, copy, "Inmueble duplicado.");
      }),
    });
}
