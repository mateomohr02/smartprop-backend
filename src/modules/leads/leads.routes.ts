import {
  CreateLeadActivitySchema,
  CreateManualLeadSchema,
  CreateVisitSchema,
  LeadListQuerySchema,
  PublicLeadRequestSchema,
  TransitionLeadSchema,
  UpdateLeadSchema,
  UpdateVisitSchema,
  VisitListQuerySchema,
  type CreateLeadActivity,
  type CreateManualLead,
  type CreateVisit,
  type LeadListQuery,
  type PublicLeadRequest,
  type TransitionLead,
  type UpdateLead,
  type UpdateVisit,
  type VisitListQuery,
} from "@smartprop/shared";
import type { Request, RequestHandler, Response } from "express";
import type { Sequelize } from "sequelize";
import { createLeadRepository } from "../../db/repositories/lead.repository.js";
import type { TurnstileVerifier } from "../../integrations/turnstile/index.js";
import type { Clock } from "../../shared/clock/index.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRateLimit, RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { validateBody } from "../../shared/middlewares/validateBody.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { sessionRateLimits, validateQuery } from "../catalog/catalog.http.js";
import { LEADS_SCOPES, resolveLeadsConfig, type LeadsConfig } from "./leads.config.js";
import { translateDbError } from "./leads.errors.js";
import { createIntakeService } from "./leads.intake.js";
import {
  contactRateLimits,
  honeypotGuard,
  requireSignedClientIp,
  type LeadRejectionSink,
  sendReceived,
  turnstileGuard,
  visitorRateLimit,
} from "./leads.public.guards.js";
import { createLeadService } from "./leads.service.js";
import type { DailySaltProvider } from "../metrics/metrics.visitor.js";
import { SITE_HEADERS } from "../../shared/middlewares/validateSiteSignature.protocol.js";
import { createVisitService } from "./visits.service.js";

export interface LeadsModuleDeps {
  /** Conexion del rol `app` (las consultas corren en la transaccion del contexto del request). */
  sequelize: Sequelize;
  clock: Clock;
  limiter: RateLimiter;
  /** Verificador de Cloudflare Turnstile (real o falso). */
  turnstile: TurnstileVerifier;
  config?: Partial<LeadsConfig> | undefined;
  /** Cuenta en `MetricRejection` los rechazos del formulario (honeypot, Turnstile, limites). Opcional (M6-03). */
  rejections?: LeadRejectionSink | undefined;
  /**
   * Sal diaria de la ingesta de metricas (la MISMA instancia): une el lead con el evento de entrada del visitante
   * (BUG-M5-06-1). Sin ella, el lead no se atribuye por el visitante.
   */
  salts?: DailySaltProvider | undefined;
}

const MINUTE_MS = 60_000;

/**
 * IP y user-agent del visitante del request firmado (ambos dentro de la firma HMAC; la IP ya la exigio
 * `requireSignedClientIp`). Solo en memoria: sirven para el hash diario. Sin user-agent no hay union con la entrada.
 */
function visitorOf(req: Request, res: Response): { ip: string; userAgent: string } | undefined {
  const ip = res.locals.site?.clientIp;
  const userAgent = req.headers[SITE_HEADERS.userAgent];
  if (ip === undefined || typeof userAgent !== "string" || userAgent.length === 0) return undefined;
  return { ip, userAgent };
}

/** Limite de escritura del CRM por inmobiliaria y por usuario de la SESION (nunca del body). */
export function leadsWriteLimits(limiter: RateLimiter, config: LeadsConfig): RequestHandler[] {
  return sessionRateLimits(
    limiter,
    {
      tenant: {
        scope: LEADS_SCOPES.writeTenant,
        limit: config.writePerTenantPerMinute,
        windowMs: MINUTE_MS,
      },
      user: {
        scope: LEADS_SCOPES.writeUser,
        limit: config.writePerUserPerMinute,
        windowMs: MINUTE_MS,
      },
    },
    false,
  );
}

/**
 * CRM de leads (D6, L03, L04). Dos superficies:
 *
 * - `public` — `POST /public/leads`: el formulario del sitio. Cadena que arma el registro (L01): rate limit por
 *   IP del servidor del sitio -> firma HMAC (el UNICO origen del tenant) -> rate limit por tenant ->
 *   `validateTenant` (503 si el sitio esta suspendido) -> transaccion de tenant. Luego los guardas de L03:
 *   honeypot -> rate limit por IP del visitante -> Turnstile -> Zod -> rate limit por contacto. NO usa `body:` del
 *   registro (que valida ANTES de los middlewares propios): el honeypot y Turnstile van antes del Zod.
 * - `panel` — lista, detalle, carga manual, reasignacion, transicion y notas de leads; agenda de visitas. Todos
 *   los roles del tenant (D10); un recurso de otro tenant es 404.
 */
export function registerLeadRoutes(registry: RouteRegistry, deps: LeadsModuleDeps): void {
  const config = resolveLeadsConfig(deps.config);
  const repository = createLeadRepository(deps.sequelize);
  const intake = createIntakeService({ clock: deps.clock, salts: deps.salts });
  const leads = createLeadService({ repository, intake, clock: deps.clock });
  const visits = createVisitService({ repository, clock: deps.clock });
  const writeLimits = leadsWriteLimits(deps.limiter, config);
  const id = (req: Request): string => String(req.params.id);

  const publicIpLimit: RouteRateLimit = {
    scope: LEADS_SCOPES.publicIp,
    limit: config.publicIpPerMinute,
    windowMs: MINUTE_MS,
  };

  registry
    .defineRoute({
      method: "post",
      path: "/api/v1/public/leads",
      surface: "public",
      rateLimit: publicIpLimit,
      tenantRateLimit: { limit: config.publicTenantPerMinute, windowMs: MINUTE_MS },
      middlewares: [
        requireSignedClientIp(),
        honeypotGuard(deps.rejections),
        visitorRateLimit(deps.limiter, config, deps.rejections),
        turnstileGuard(deps.turnstile, deps.rejections),
        validateBody(PublicLeadRequestSchema),
        ...contactRateLimits(deps.limiter, config, deps.rejections),
      ],
      handler: catchAsync(async (req, res) => {
        const body = req.body as PublicLeadRequest;
        await intake
          .record({
            source: "form",
            name: body.name,
            email: body.email,
            phone: body.phone,
            listingId: body.listingId,
            message: body.message,
            locale: body.locale,
            attribution: body.attribution,
            visitor: visitorOf(req, res),
            consentTextVersion: body.consentTextVersion,
            requirePublishedListing: true,
            markSeen: false,
            enqueueEmails: true,
          })
          .catch(translateDbError);
        sendReceived(res, 201);
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/leads",
      surface: "panel",
      lists: "Lead",
      middlewares: [validateQuery(LeadListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(
          res,
          200,
          await leads.list(requireSession(res), res.locals.query as LeadListQuery),
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/leads",
      surface: "panel",
      body: CreateManualLeadSchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        const created = await leads.createManual(requireSession(res), req.body as CreateManualLead);
        sendResponse(res, 201, created, "Consulta cargada.");
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/leads/:id",
      surface: "panel",
      resource: { param: "id", model: "Lead" },
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await leads.get(id(req)));
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/leads/:id",
      surface: "panel",
      resource: { param: "id", model: "Lead" },
      body: UpdateLeadSchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await leads.update(requireSession(res), id(req), req.body as UpdateLead),
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/leads/:id/transition",
      surface: "panel",
      resource: { param: "id", model: "Lead" },
      body: TransitionLeadSchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await leads.transition(requireSession(res), id(req), req.body as TransitionLead),
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/leads/:id/activities",
      surface: "panel",
      resource: { param: "id", model: "Lead" },
      body: CreateLeadActivitySchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        const activity = await leads.addActivity(
          requireSession(res),
          id(req),
          req.body as CreateLeadActivity,
        );
        sendResponse(res, 201, activity, "Actividad registrada.");
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/visits",
      surface: "panel",
      lists: "Visit",
      middlewares: [validateQuery(VisitListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await visits.list(res.locals.query as VisitListQuery));
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/visits",
      surface: "panel",
      body: CreateVisitSchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        const created = await visits.create(requireSession(res), req.body as CreateVisit);
        sendResponse(res, 201, created, "Visita agendada.");
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/visits/:id",
      surface: "panel",
      resource: { param: "id", model: "Visit" },
      body: UpdateVisitSchema,
      middlewares: writeLimits,
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await visits.update(requireSession(res), id(req), req.body as UpdateVisit),
        );
      }),
    });
}
