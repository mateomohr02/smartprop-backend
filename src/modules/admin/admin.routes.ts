import {
  AdminChangeTenantStatusSchema,
  AdminTenantListQuerySchema,
  CreateAdminTenantSchema,
  DeploymentListQuerySchema,
  ErrorLogActionSchema,
  ErrorLogListQuerySchema,
  OutboxFailedListQuerySchema,
  RetryOutboxJobSchema,
  OnboardingChecklistItemSchema,
  RetryOnboardingRequestSchema,
  SetEmailDomainStatusSchema,
  SetTenantComplimentaryRequestSchema,
  UpdateAdminTenantSchema,
  UpdateChecklistItemSchema,
  UpdateTenantEmailSenderSchema,
  UpdateTenantFeaturesSchema,
  type AdminChangeTenantStatus,
  type AdminTenantListQuery,
  type CreateAdminTenant,
  type DeploymentListQuery,
  type ErrorLogAction,
  type ErrorLogListQuery,
  type OutboxFailedListQuery,
  type RetryOutboxJob,
  type OnboardingChecklistItem,
  type SetEmailDomainStatus,
  type SetTenantComplimentaryRequest,
  type UpdateAdminTenant,
  type UpdateChecklistItem,
  type UpdateTenantEmailSender,
  type UpdateTenantFeatures,
} from "@smartprop/shared";
import type { RequestHandler } from "express";
import type { Sequelize } from "sequelize";
import { z } from "zod";
import {
  createSqlAdminBillingSource,
  type AdminBillingSource,
} from "../../db/repositories/admin-billing.repository.js";
import { createAdminDeploymentRepository } from "../../db/repositories/admin-deployment.repository.js";
import { createAdminOpsRepository } from "../../db/repositories/admin-ops.repository.js";
import { createAdminTenantRepository } from "../../db/repositories/admin-tenant.repository.js";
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
} from "./admin.config.js";
import { createAdminDeploymentService } from "./admin-deployment.service.js";
import { createAdminOnboardingService } from "./admin-onboarding.service.js";
import { createAdminOpsService } from "./admin-ops.service.js";
import { createAdminTenantService } from "./admin-tenant.service.js";

export interface AdminModuleDeps {
  /** Conexion del rol `app` (las consultas corren en la transaccion `superadmin` del request). */
  sequelize: Sequelize;
  clock: Clock;
  /** Planes y features (tablas de M8 detras de un puerto). Por defecto, el adaptador SQL. */
  billing?: AdminBillingSource | undefined;
  config?: Partial<AdminConfig> | undefined;
}

/** `:item` de la checklist: un valor del enum; cualquier otro es 404 (no existe ese recurso). */
const itemParam: RequestHandler = (req, res, next) => {
  const parsed = OnboardingChecklistItemSchema.safeParse(req.params.item);
  if (!parsed.success) {
    next(notFound());
    return;
  }
  res.locals.checklistItem = parsed.data;
  next();
};

/** El cuerpo del reintento es opcional (Express 5 deja `req.body` indefinido sin cuerpo). */
const OptionalEmptyBody = z.preprocess((value) => value ?? {}, RetryOnboardingRequestSchema);

/**
 * Backoffice de inmobiliarias (B1; M9-02). Superficie `admin`: JWT `aud=admin`, 2FA completo y rol `superadmin` (el
 * registro monta `authenticate(admin)` + `restrictTo("superadmin")` y abre la transaccion con `app.role = 'superadmin'`).
 * Sin suscripcion ni tenant. El `:id` es siempre un tenant: un UUID invalido o inexistente responde 404 (antes de
 * validar el cuerpo). El superadmin nunca lee `User`, `Invitation` ni datos de leads (SEC-15, SEC-11): ninguna ruta
 * los toca. Los despliegues los escribe el script de platform; aca solo se leen.
 */
export function registerAdminRoutes(registry: RouteRegistry, deps: AdminModuleDeps): void {
  const config = resolveAdminConfig(deps.config);
  const billing = deps.billing ?? createSqlAdminBillingSource(deps.sequelize);
  const tenants = createAdminTenantService({
    sequelize: deps.sequelize,
    tenants: createAdminTenantRepository(deps.sequelize),
    billing,
    clock: deps.clock,
  });
  const onboarding = createAdminOnboardingService({ clock: deps.clock });
  const deployments = createAdminDeploymentService(createAdminDeploymentRepository(deps.sequelize));
  const ops = createAdminOpsService({
    repository: createAdminOpsRepository(deps.sequelize),
    clock: deps.clock,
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
      path: "/api/v1/admin/tenants",
      surface: "admin",
      rateLimit: read,
      middlewares: [validateQuery(AdminTenantListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await tenants.list(res.locals.query as AdminTenantListQuery));
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/tenants",
      surface: "admin",
      rateLimit: critical,
      middlewares: [validateBody(CreateAdminTenantSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          201,
          await tenants.create(requireSession(res), req.body as CreateAdminTenant),
          "Inmobiliaria creada. Ejecutá el comando de onboarding.",
        );
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/tenants/:id",
      surface: "admin",
      rateLimit: read,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await tenants.detail(String(req.params.id)));
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/admin/tenants/:id",
      surface: "admin",
      rateLimit: write,
      middlewares: [idParam, validateBody(UpdateAdminTenantSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await tenants.update(
            requireSession(res),
            String(req.params.id),
            req.body as UpdateAdminTenant,
          ),
          "Inmobiliaria actualizada.",
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/tenants/:id/status",
      surface: "admin",
      rateLimit: critical,
      middlewares: [idParam, validateBody(AdminChangeTenantStatusSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await tenants.changeStatus(
            requireSession(res),
            String(req.params.id),
            req.body as AdminChangeTenantStatus,
          ),
          "Estado actualizado.",
        );
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/admin/tenants/:id/complimentary",
      surface: "admin",
      rateLimit: critical,
      middlewares: [idParam],
      body: SetTenantComplimentaryRequestSchema,
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await tenants.setComplimentary(
            requireSession(res),
            String(req.params.id),
            req.body as SetTenantComplimentaryRequest,
          ),
          "Bonificacion registrada.",
        );
      }),
    })
    .defineRoute({
      method: "delete",
      path: "/api/v1/admin/tenants/:id/complimentary",
      surface: "admin",
      rateLimit: critical,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await tenants.clearComplimentary(requireSession(res), String(req.params.id)),
          "Bonificacion quitada.",
        );
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/tenants/:id/health",
      surface: "admin",
      rateLimit: read,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await tenants.health(String(req.params.id)));
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/tenants/:id/features",
      surface: "admin",
      rateLimit: read,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await tenants.features(String(req.params.id)));
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/admin/tenants/:id/features",
      surface: "admin",
      rateLimit: write,
      middlewares: [idParam, validateBody(UpdateTenantFeaturesSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await tenants.updateFeatures(
            requireSession(res),
            String(req.params.id),
            req.body as UpdateTenantFeatures,
          ),
          "Funcionalidades actualizadas.",
        );
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/admin/tenants/:id/email-sender",
      surface: "admin",
      rateLimit: write,
      middlewares: [idParam, validateBody(UpdateTenantEmailSenderSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await tenants.updateEmailSender(
            requireSession(res),
            String(req.params.id),
            req.body as UpdateTenantEmailSender,
          ),
          "Remitente actualizado.",
        );
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/admin/tenants/:id/email-domain-status",
      surface: "admin",
      rateLimit: write,
      middlewares: [idParam, validateBody(SetEmailDomainStatusSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await tenants.setEmailDomainStatus(
            requireSession(res),
            String(req.params.id),
            req.body as SetEmailDomainStatus,
          ),
          "Estado del dominio de email actualizado.",
        );
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/tenants/:id/onboarding",
      surface: "admin",
      rateLimit: read,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await onboarding.run(String(req.params.id)));
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/tenants/:id/onboarding/retry",
      surface: "admin",
      rateLimit: write,
      middlewares: [idParam, validateBody(OptionalEmptyBody)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await onboarding.retry(requireSession(res), String(req.params.id)),
          "Pasos fallidos listos para reintentar.",
        );
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/tenants/:id/checklist",
      surface: "admin",
      rateLimit: read,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await onboarding.checklist(String(req.params.id)));
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/admin/tenants/:id/checklist/:item",
      surface: "admin",
      rateLimit: write,
      middlewares: [idParam, itemParam, validateBody(UpdateChecklistItemSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await onboarding.updateChecklistItem(
            requireSession(res),
            String(req.params.id),
            res.locals.checklistItem as OnboardingChecklistItem,
            req.body as UpdateChecklistItem,
          ),
          "Checklist actualizada.",
        );
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/deployments",
      surface: "admin",
      rateLimit: read,
      middlewares: [validateQuery(DeploymentListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await deployments.list(res.locals.query as DeploymentListQuery));
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/tenants/:id/deployment",
      surface: "admin",
      rateLimit: read,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await deployments.latestForTenant(String(req.params.id)));
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/errors",
      surface: "admin",
      rateLimit: read,
      middlewares: [validateQuery(ErrorLogListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await ops.listErrors(res.locals.query as ErrorLogListQuery));
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/errors/:id",
      surface: "admin",
      rateLimit: read,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await ops.getError(String(req.params.id)));
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/errors/:id/resolve",
      surface: "admin",
      rateLimit: write,
      middlewares: [idParam, validateBody(ErrorLogActionSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await ops.resolveError(
            requireSession(res),
            String(req.params.id),
            req.body as ErrorLogAction,
          ),
          "Error resuelto.",
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/errors/:id/reopen",
      surface: "admin",
      rateLimit: write,
      middlewares: [idParam, validateBody(ErrorLogActionSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await ops.reopenError(
            requireSession(res),
            String(req.params.id),
            req.body as ErrorLogAction,
          ),
          "Error reabierto.",
        );
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/outbox",
      surface: "admin",
      rateLimit: read,
      middlewares: [validateQuery(OutboxFailedListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await ops.listFailedJobs(res.locals.query as OutboxFailedListQuery));
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/outbox/:id/retry",
      surface: "admin",
      rateLimit: write,
      middlewares: [idParam, validateBody(RetryOutboxJobSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await ops.retryJob(
            requireSession(res),
            String(req.params.id),
            req.body as RetryOutboxJob,
          ),
          "Envio reintentado.",
        );
      }),
    });
}
