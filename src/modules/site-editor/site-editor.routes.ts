import {
  CreateSitePreviewRequestSchema,
  ExchangeSitePreviewRequestSchema,
  PREVIEW_CACHE_CONTROL,
  PREVIEW_ROBOTS_TAG,
  PublishSiteRequestSchema,
  RollbackSiteRequestSchema,
  SaveSiteDraftSchema,
  SiteVersionListQuerySchema,
  SiteVersionParamSchema,
  type ExchangeSitePreviewRequest,
  type PublishSiteRequest,
  type RollbackSiteRequest,
  type SaveSiteDraft,
  type SiteVersionListQuery,
} from "@smartprop/shared";
import type { RequestHandler } from "express";
import type { Sequelize } from "sequelize";
import { z } from "zod";
import {
  createSqlAdminBillingSource,
  type AdminBillingSource,
} from "../../db/repositories/admin-billing.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { notFound } from "../../shared/http/errors.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRateLimit, RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { requireUuidParam } from "../../shared/middlewares/requireUuidParam.js";
import { validateBody } from "../../shared/middlewares/validateBody.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { validateQuery } from "../catalog/catalog.http.js";
import {
  ADMIN_PUBLISH_SCOPE,
  ADMIN_READ_SCOPE,
  ADMIN_WRITE_SCOPE,
  MINUTE_MS,
  resolveAdminConfig,
  type AdminConfig,
} from "../admin/admin.config.js";
import { denyAllSiteFeatures, type SiteFeatureSource } from "../public-site/public-site.config.js";
import { createSiteEditorService } from "./site-editor.service.js";
import { createSitePreviewExchange } from "./site-preview.exchange.js";
import { createPreviewSessions } from "./site-preview.sessions.js";

export interface SiteEditorModuleDeps {
  sequelize: Sequelize;
  clock: Clock;
  /** Clave de la vista previa (ver `derivePreviewKey`). */
  previewKey: Buffer;
  billing?: AdminBillingSource | undefined;
  /** Features del tenant para el canje (las mismas que usa el sitio publico). Por defecto, cerrado. */
  features?: SiteFeatureSource | undefined;
  config?: Partial<AdminConfig> | undefined;
  /** Tope por minuto del canje, por IP (antes de la firma) y por tenant (despues). */
  exchangePerMinute?: number;
  /** Lecturas de sesion por minuto (por IP antes de la firma y por tenant despues). */
  sessionReadPerMinute?: number;
}

const DEFAULT_EXCHANGE_PER_MINUTE = 600;
const DEFAULT_SESSION_READ_PER_MINUTE = 1_200;

const versionParam: RequestHandler = (req, res, next) => {
  const parsed = SiteVersionParamSchema.safeParse({ version: req.params.version });
  if (!parsed.success) {
    next(notFound());
    return;
  }
  res.locals.siteVersion = parsed.data.version;
  next();
};

const OptionalPublishBody = z.preprocess((value) => value ?? {}, PublishSiteRequestSchema);
const OptionalRollbackBody = z.preprocess((value) => value ?? {}, RollbackSiteRequestSchema);
const OptionalPreviewBody = z.preprocess((value) => value ?? {}, CreateSitePreviewRequestSchema);

/**
 * Editor del sitio (B2; L07; M9-02). Rutas `admin` (superadmin con 2FA) bajo `/admin/tenants/:id/site/**` y UNA ruta
 * `public` (`POST /public/site/preview`) que usa el servidor del sitio con su firma HMAC para canjear el token de la
 * vista previa por el borrador. `:id` invalido o inexistente: 404 antes de validar el cuerpo.
 */
export function registerSiteEditorRoutes(
  registry: RouteRegistry,
  deps: SiteEditorModuleDeps,
): void {
  const config = resolveAdminConfig(deps.config);
  const service = createSiteEditorService({
    sequelize: deps.sequelize,
    billing: deps.billing ?? createSqlAdminBillingSource(deps.sequelize),
    clock: deps.clock,
    previewKey: deps.previewKey,
  });
  const sessions = createPreviewSessions({ clock: deps.clock });
  const exchange = createSitePreviewExchange({
    previewKey: deps.previewKey,
    features: deps.features ?? denyAllSiteFeatures,
    clock: deps.clock,
    sessions,
  });
  const idParam = requireUuidParam("id");
  const read: RouteRateLimit = {
    scope: ADMIN_READ_SCOPE,
    limit: config.readPerMinute,
    windowMs: MINUTE_MS,
  };
  const write: RouteRateLimit = {
    scope: ADMIN_WRITE_SCOPE,
    limit: config.writePerMinute,
    windowMs: MINUTE_MS,
  };
  const critical: RouteRateLimit = {
    scope: ADMIN_PUBLISH_SCOPE,
    limit: config.publishPerMinute,
    windowMs: MINUTE_MS,
  };

  registry
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/tenants/:id/site/draft",
      surface: "admin",
      rateLimit: read,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await service.getDraft(String(req.params.id)));
      }),
    })
    .defineRoute({
      method: "patch",
      path: "/api/v1/admin/tenants/:id/site/draft",
      surface: "admin",
      rateLimit: write,
      middlewares: [idParam, validateBody(SaveSiteDraftSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.saveDraft(
            requireSession(res),
            String(req.params.id),
            req.body as SaveSiteDraft,
          ),
          "Borrador guardado.",
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/tenants/:id/site/publish",
      surface: "admin",
      rateLimit: critical,
      middlewares: [idParam, validateBody(OptionalPublishBody)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.publish(
            requireSession(res),
            String(req.params.id),
            req.body as PublishSiteRequest,
          ),
          "Sitio publicado.",
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/tenants/:id/site/rollback/:version",
      surface: "admin",
      rateLimit: critical,
      middlewares: [idParam, versionParam, validateBody(OptionalRollbackBody)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.rollback(
            requireSession(res),
            String(req.params.id),
            res.locals.siteVersion as number,
            req.body as RollbackSiteRequest,
          ),
          "Version restaurada.",
        );
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/tenants/:id/site/versions",
      surface: "admin",
      rateLimit: read,
      middlewares: [idParam, validateQuery(SiteVersionListQuerySchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.listVersions(
            String(req.params.id),
            res.locals.query as SiteVersionListQuery,
          ),
        );
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/tenants/:id/site/versions/:version",
      surface: "admin",
      rateLimit: read,
      middlewares: [idParam, versionParam],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.getVersion(String(req.params.id), res.locals.siteVersion as number),
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/tenants/:id/site/preview",
      surface: "admin",
      rateLimit: write,
      middlewares: [idParam, validateBody(OptionalPreviewBody)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.createPreview(requireSession(res), String(req.params.id)),
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/public/site/preview",
      surface: "public",
      rateLimit: {
        scope: "public-site:preview:ip",
        limit: deps.exchangePerMinute ?? DEFAULT_EXCHANGE_PER_MINUTE,
        windowMs: MINUTE_MS,
      },
      middlewares: [validateBody(ExchangeSitePreviewRequestSchema)],
      handler: catchAsync(async (req, res) => {
        const body = req.body as ExchangeSitePreviewRequest;
        const dto = await exchange.exchange(body.token);
        // La vista previa nunca se cachea ni se indexa (L07; D3 punto 5: tampoco cuenta en las metricas).
        res.setHeader("Cache-Control", PREVIEW_CACHE_CONTROL);
        res.setHeader("X-Robots-Tag", PREVIEW_ROBOTS_TAG);
        sendResponse(res, 200, dto);
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/public/site/preview/:sessionId",
      surface: "public",
      rateLimit: {
        scope: "public-site:preview-session:ip",
        limit: deps.sessionReadPerMinute ?? DEFAULT_SESSION_READ_PER_MINUTE,
        windowMs: MINUTE_MS,
      },
      // El sitio la consulta en cada pagina de la vista previa: por tenant admite mas que el canje, pero acotado.
      tenantRateLimit: { limit: DEFAULT_SESSION_READ_PER_MINUTE, windowMs: MINUTE_MS },
      handler: catchAsync(async (req, res) => {
        // Un id con otra forma (o inexistente, vencido, de otro tenant) responde el MISMO 404. El id jamas se loguea.
        const dto = await sessions.read(String(req.params.sessionId));
        res.setHeader("Cache-Control", PREVIEW_CACHE_CONTROL);
        res.setHeader("X-Robots-Tag", PREVIEW_ROBOTS_TAG);
        sendResponse(res, 200, dto);
      }),
    })
    .defineRoute({
      method: "delete",
      path: "/api/v1/public/site/preview/:sessionId",
      surface: "public",
      rateLimit: {
        scope: "public-site:preview-session-revoke:ip",
        limit: deps.exchangePerMinute ?? DEFAULT_EXCHANGE_PER_MINUTE,
        windowMs: MINUTE_MS,
      },
      handler: catchAsync(async (req, res) => {
        // "Salir" de la vista previa. Un id inexistente, ya revocado o de otro tenant responde el MISMO 404; el id no se loguea.
        await sessions.revoke(String(req.params.sessionId));
        res.setHeader("Cache-Control", PREVIEW_CACHE_CONTROL);
        res.status(204).end();
      }),
    });
}
