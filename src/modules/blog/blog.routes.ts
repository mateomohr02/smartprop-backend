import {
  CreatePostSchema,
  PostListQuerySchema,
  PostMediaSignRequestSchema,
  PostTransitionSchema,
  blogCloudinaryFolder,
  type CreatePostBody,
  type PostListQuery,
  type PostTransition,
  type UpdatePostBody,
} from "@smartprop/shared";
import type { Request, RequestHandler } from "express";
import type { Sequelize } from "sequelize";
import { createPostRepository } from "../../db/repositories/post.repository.js";
import type { MediaStorage } from "../../integrations/cloudinary/index.js";
import type { Clock } from "../../shared/clock/index.js";
import { notFound } from "../../shared/http/errors.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { sessionRateLimits, validateQuery } from "../catalog/catalog.http.js";
import { toSignResponse } from "../media/media.mapper.js";
import { SIGNED_ALLOWED_FORMATS } from "../media/media.rules.js";
import { BLOG_FEATURE, BLOG_SCOPES, resolveBlogConfig, type BlogConfig } from "./blog.config.js";
import { translateDbError } from "./blog.errors.js";
import { createPostService } from "./blog.service.js";
import { validatePostBody } from "./blog.validation.js";

export interface BlogModuleDeps {
  /** Conexion del rol `app` (las consultas corren en la transaccion del contexto del request). */
  sequelize: Sequelize;
  clock: Clock;
  limiter: RateLimiter;
  /** Cloudinary real o falso: firma las subidas y arma las URLs de entrega de la portada. */
  storage: MediaStorage;
  config?: Partial<BlogConfig> | undefined;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/**
 * Blog en el panel (M7-02; D5, D10, D17, L08). Superficie `panel`: `Cache-Control: private, no-store` lo pone el registro.
 * TODOS los roles del tenant operan el blog (D10); una nota de otro tenant responde 404. La feature `blog` del plan es
 * obligatoria (`requireFeature`: 403 `FEATURE_NOT_AVAILABLE` si el plan no la incluye; falla cerrado hasta M8).
 *
 * El cuerpo se valida en dos pasadas: `validateBody` del registro (forma y normalizacion con el schema de
 * `@smartprop/shared`) y `validatePostBody` (con el tenant de la SESION: imagenes solo de la carpeta del blog propia).
 * `POST /posts/media/sign` se declara antes de `/posts/:id/...` (literal primero).
 */
export function registerBlogRoutes(registry: RouteRegistry, deps: BlogModuleDeps): void {
  const config = resolveBlogConfig(deps.config);
  const service = createPostService({
    repository: createPostRepository(deps.sequelize),
    clock: deps.clock,
    coverUrls: (cloudinaryId) => deps.storage.deliveryUrls("image", cloudinaryId),
  });
  const id = (req: Request): string => String(req.params.id);
  const feature = BLOG_FEATURE;
  const post = { param: "id", model: "Post" } as const;

  const writeLimits: RequestHandler[] = sessionRateLimits(
    deps.limiter,
    {
      tenant: {
        scope: BLOG_SCOPES.writeTenant,
        limit: config.writePerTenantPerMinute,
        windowMs: MINUTE_MS,
      },
      user: {
        scope: BLOG_SCOPES.writeUser,
        limit: config.writePerUserPerMinute,
        windowMs: MINUTE_MS,
      },
    },
    false,
  );
  const signLimits: RequestHandler[] = sessionRateLimits(
    deps.limiter,
    {
      tenant: {
        scope: BLOG_SCOPES.signTenant,
        limit: config.signPerTenantPerHour,
        windowMs: HOUR_MS,
      },
      user: { scope: BLOG_SCOPES.signUser, limit: config.signPerUserPerHour, windowMs: HOUR_MS },
    },
    false,
  );

  registry
    .defineRoute({
      method: "get",
      path: "/api/v1/posts",
      surface: "panel",
      feature,
      lists: "Post",
      middlewares: [validateQuery(PostListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.list(res.locals.query as PostListQuery));
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/posts",
      surface: "panel",
      feature,
      body: CreatePostSchema,
      middlewares: [...writeLimits, validatePostBody("create")],
      handler: catchAsync(async (req, res) => {
        const created = await service
          .create(requireSession(res), req.body as CreatePostBody)
          .catch(translateDbError);
        sendResponse(res, 201, created, "Borrador creado.");
      }),
    })
    .defineRoute({
      // Firma de subida de una imagen del blog (portada o cuerpo): carpeta del tenant, solo imagenes. Literal antes de `:id`.
      method: "post",
      path: "/api/v1/posts/media/sign",
      surface: "panel",
      feature,
      body: PostMediaSignRequestSchema,
      middlewares: signLimits,
      handler: catchAsync((_req, res) => {
        const { tenantId } = requireSession(res);
        if (!tenantId) throw notFound();
        // La carpeta sale de la SESION; el nombre del archivo lo genera Cloudinary (aleatorio). La firma incluye
        // `allowed_formats`: sin eso serviria en /raw/upload o /auto/upload para subir cualquier archivo.
        const signed = deps.storage.signUpload({
          folder: blogCloudinaryFolder(tenantId),
          resourceType: "image",
          timestamp: Math.floor(deps.clock.now().getTime() / 1000),
          allowedFormats: SIGNED_ALLOWED_FORMATS.image,
        });
        sendResponse(res, 200, toSignResponse(signed));
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/posts/:id",
      surface: "panel",
      feature,
      resource: post,
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await service.get(id(req)));
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/posts/:id",
      surface: "panel",
      feature,
      resource: post,
      // Sin `body` del registro: `validatePostBody("update")` valida el pedido CRUDO (necesita saber si viajo `status`).
      middlewares: [...writeLimits, validatePostBody("update")],
      handler: catchAsync(async (req, res) => {
        const updated = await service
          .update(requireSession(res), id(req), req.body as UpdatePostBody)
          .catch(translateDbError);
        sendResponse(res, 200, updated);
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/posts/:id/transition",
      surface: "panel",
      feature,
      resource: post,
      body: PostTransitionSchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        const result = await service
          .transition(requireSession(res), id(req), req.body as PostTransition)
          .catch(translateDbError);
        sendResponse(res, 200, result);
      }),
    });
}
