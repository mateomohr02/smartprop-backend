import {
  MediaOrderSchema,
  MediaRegisterSchema,
  MediaSignRequestSchema,
  UpdateMediaSchema,
  type MediaOrderInput,
  type MediaRegisterInput,
  type MediaSignRequest,
  type UpdateMediaInput,
} from "@smartprop/shared";
import type { Request, RequestHandler, Response } from "express";
import type { Logger } from "pino";
import type { Sequelize } from "sequelize";
import { createMediaRepository } from "../../db/repositories/media.repository.js";
import type { MediaStorage } from "../../integrations/cloudinary/index.js";
import type { Clock } from "../../shared/clock/index.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { rateLimit, type RateLimiter } from "../../shared/ratelimit/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { MEDIA_SCOPES, resolveMediaConfig, type MediaConfig } from "./media.config.js";
import { createMediaService, type PendingDestroy } from "./media.service.js";

export interface MediaModuleDeps {
  /** Conexion del rol `app` (las consultas corren en la transaccion del contexto del request). */
  sequelize: Sequelize;
  clock: Clock;
  limiter: RateLimiter;
  logger: Logger;
  /** Cloudinary real o falso: el modulo no sabe cual. */
  storage: MediaStorage;
  config?: Partial<MediaConfig>;
}

const HOUR_MS = 3_600_000;

/** Rate limit por tenant y por usuario de la SESION (ya autenticada; nunca del body ni de headers). */
function sessionLimits(
  limiter: RateLimiter,
  scopes: { tenant: string; user: string },
  limits: { tenant: number; user: number },
): RequestHandler[] {
  const session = (req: Request) => req.res?.locals.session;
  return [
    rateLimit({
      limiter,
      limit: limits.tenant,
      windowMs: HOUR_MS,
      failOpen: false,
      keys: (req) => [{ scope: scopes.tenant, value: session(req)?.tenantId ?? undefined }],
    }),
    rateLimit({
      limiter,
      limit: limits.user,
      windowMs: HOUR_MS,
      failOpen: false,
      keys: (req) => [{ scope: scopes.user, value: session(req)?.userId }],
    }),
  ];
}

/**
 * Ejecuta el borrado en Cloudinary cuando la respuesta ya se envio. El middleware de transaccion confirma
 * ANTES de responder: si el commit falla, el status final es 500 y no se destruye nada. Un fallo del
 * proveedor no cambia la respuesta (la fila ya se borro) y no se propaga.
 */
function afterCommit(res: Response, pending: PendingDestroy): void {
  res.once("finish", () => {
    if (res.statusCode >= 400) return;
    pending.run().catch(() => undefined);
  });
}

/**
 * Medios de un inmueble (M3-04, D10: todos los roles, sobre los inmuebles de su tenant). El navegador sube
 * DIRECTO a Cloudinary con una firma restringida a la carpeta del inmueble; la API registra despues el
 * archivo verificando contra el proveedor. `order` se declara antes que `:mediaId` (literal primero).
 */
export function registerMediaRoutes(registry: RouteRegistry, deps: MediaModuleDeps): void {
  const config = resolveMediaConfig(deps.config);
  const service = createMediaService({
    repository: createMediaRepository(deps.sequelize),
    storage: deps.storage,
    clock: deps.clock,
    config,
    logger: deps.logger,
  });
  const property = { param: "id", model: "Property" } as const;
  const media = { param: "mediaId", model: "PropertyMedia" } as const;
  const id = (req: Request): string => String(req.params.id);
  const mediaId = (req: Request): string => String(req.params.mediaId);

  const limits = (scopes: { tenant: string; user: string }): RequestHandler[] =>
    sessionLimits(deps.limiter, scopes, {
      tenant: config.ratePerTenantPerHour,
      user: config.ratePerUserPerHour,
    });

  registry
    .defineRoute({
      method: "post",
      path: "/api/v1/properties/:id/media/sign",
      surface: "panel",
      resource: property,
      body: MediaSignRequestSchema,
      middlewares: limits({ tenant: MEDIA_SCOPES.signTenant, user: MEDIA_SCOPES.signUser }),
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.sign(requireSession(res), id(req), req.body as MediaSignRequest),
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/properties/:id/media",
      surface: "panel",
      resource: property,
      body: MediaRegisterSchema,
      middlewares: [
        ...limits({ tenant: MEDIA_SCOPES.registerTenant, user: MEDIA_SCOPES.registerUser }),
        // Cuota de la Admin API de Cloudinary: la cuenta es una sola para todas las inmobiliarias.
        rateLimit({
          limiter: deps.limiter,
          limit: config.globalRatePerHour,
          windowMs: HOUR_MS,
          failOpen: false,
          keys: () => [{ scope: MEDIA_SCOPES.registerGlobal, value: "all" }],
        }),
      ],
      handler: catchAsync(async (req, res) => {
        const created = await service.addUploaded(
          requireSession(res),
          id(req),
          req.body as MediaRegisterInput,
        );
        sendResponse(res, 201, created, "Archivo agregado.");
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/properties/:id/media/order",
      surface: "panel",
      resource: property,
      body: MediaOrderSchema,
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await service.reorder(id(req), req.body as MediaOrderInput));
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/properties/:id/media/:mediaId",
      surface: "panel",
      resource: [property, media],
      body: UpdateMediaSchema,
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.updateAlt(id(req), mediaId(req), req.body as UpdateMediaInput),
        );
      }),
    })
    .defineRoute({
      method: "delete",
      path: "/api/v1/properties/:id/media/:mediaId",
      surface: "panel",
      resource: [property, media],
      handler: catchAsync(async (req, res) => {
        const pending = await service.remove(requireSession(res), id(req), mediaId(req));
        afterCommit(res, pending);
        sendResponse(res, 200, null, "Archivo eliminado.");
      }),
    });
}
