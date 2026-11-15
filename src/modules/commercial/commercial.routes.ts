import {
  COMMERCIAL_INQUIRY_HTTP_STATUS,
  CommercialInquiryArchiveSchema,
  CommercialInquiryListQuerySchema,
  CommercialInquiryMarkReadSchema,
  CommercialInquiryRequestSchema,
  CommercialInquiryUnarchiveSchema,
  type CommercialInquiryArchive,
  type CommercialInquiryListQuery,
  type CommercialInquiryMarkRead,
  type CommercialInquiryRequest,
} from "@smartprop/shared";
import type { Request, RequestHandler } from "express";
import type { Sequelize } from "sequelize";
import type { z } from "zod";
import { createCommercialInquiryRepository } from "../../db/repositories/commercial-inquiry.repository.js";
import type { TurnstileVerifier } from "../../integrations/turnstile/index.js";
import type { Clock } from "../../shared/clock/index.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { requireUuidParam } from "../../shared/middlewares/requireUuidParam.js";
import { validateBody } from "../../shared/middlewares/validateBody.js";
import { rateLimit, type RateLimiter } from "../../shared/ratelimit/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { validateQuery } from "../catalog/catalog.http.js";
import { canonicalEmailKey } from "../leads/leads.canonical.js";
import { honeypotGuard, sendReceived, turnstileGuard } from "../leads/leads.public.guards.js";
import {
  COMMERCIAL_SCOPES,
  resolveCommercialConfig,
  type CommercialConfig,
} from "./commercial.config.js";
import { createCommercialService } from "./commercial.service.js";

export interface CommercialModuleDeps {
  /** Conexion del rol `app`. */
  sequelize: Sequelize;
  clock: Clock;
  /** Limitador con su pool PROPIO (los contadores se escriben aparte de la transaccion del request). */
  limiter: RateLimiter;
  /** Turnstile real o falso. */
  turnstile: TurnstileVerifier;
  config?: Partial<CommercialConfig> | undefined;
}

const HOUR_MS = 3_600_000;

/** Rate limit por email (clave canonica), DESPUES de validar: corta el correo masivo y el spam con un mismo email. */
function emailRateLimit(limiter: RateLimiter, config: CommercialConfig): RequestHandler {
  return rateLimit({
    limiter,
    limit: config.emailPerHour,
    windowMs: HOUR_MS,
    keys: (req: Request) => {
      const email = (req.body as Partial<CommercialInquiryRequest>).email;
      return [
        { scope: COMMERCIAL_SCOPES.email, value: email ? canonicalEmailKey(email) : undefined },
      ];
    },
  });
}

const DAY_MS = 86_400_000;

/** Cuerpo de `unarchive` (shared lo exporta como schema; el tipo se deriva aca). */
type CommercialInquiryUnarchive = z.infer<typeof CommercialInquiryUnarchiveSchema>;

/** Tope GLOBAL del endpoint: una clave FIJA (no depende de la IP ni del email), por hora y por dia. Va al FINAL de la cadena (despues de honeypot, Turnstile, validacion y limite por email): solo cuentan las consultas que llegan a guardarse. */
function globalRateLimits(limiter: RateLimiter, config: CommercialConfig): RequestHandler[] {
  const fixed = (scope: string, limit: number, windowMs: number): RequestHandler =>
    rateLimit({ limiter, limit, windowMs, keys: () => [{ scope, value: "all" }] });
  return [
    fixed(COMMERCIAL_SCOPES.globalHour, config.globalPerHour, HOUR_MS),
    fixed(COMMERCIAL_SCOPES.globalDay, config.globalPerDay, DAY_MS),
  ];
}

/**
 * Contacto comercial de SmartProp (M10-02). Dos superficies:
 *
 * - `commercial` — `POST /public/commercial-inquiries`: el formulario de `apps/smartprop`. NO usa la firma HMAC de un tenant: solo lo
 *   llama el servidor del sitio comercial, que firma la IP del visitante con `SMARTPROP_SERVER_SECRET` (401 si falta o es invalida).
 *   Orden: limite por IP verificada (5 por hora) -> honeypot (200 simulado) -> Turnstile (token invalido: 200 simulado; Cloudflare
 *   caido: 503) -> validacion ESTRICTA del contrato (422) -> limite por email (429) -> tope GLOBAL (hora y dia, 429) -> guardar + aviso por outbox. Respuesta
 *   identica (`{ received: true }`) para una consulta guardada y una simulada.
 * - `admin` — lista, detalle y acciones del superadmin (2FA). La lista no trae datos personales; el detalle si y deja auditoria.
 */
export function registerCommercialRoutes(
  registry: RouteRegistry,
  deps: CommercialModuleDeps,
): void {
  const config = resolveCommercialConfig(deps.config);
  const service = createCommercialService({
    sequelize: deps.sequelize,
    repository: createCommercialInquiryRepository(deps.sequelize),
    clock: deps.clock,
  });
  const idParam = requireUuidParam("id");
  const id = (req: Request): string => String(req.params.id);

  registry
    .defineRoute({
      method: "post",
      path: "/api/v1/public/commercial-inquiries",
      surface: "commercial",
      rateLimit: { scope: COMMERCIAL_SCOPES.ip, limit: config.ipPerHour, windowMs: HOUR_MS },
      // Sin `body:` del registro (que valida ANTES de los middlewares propios): el honeypot y Turnstile van antes del Zod.
      middlewares: [
        honeypotGuard(),
        turnstileGuard(deps.turnstile),
        validateBody(CommercialInquiryRequestSchema),
        emailRateLimit(deps.limiter, config),
        // Ultimo: el tope global solo cuenta consultas que llegan a guardarse (el trafico basura no lo agota).
        ...globalRateLimits(deps.limiter, config),
      ],
      handler: catchAsync(async (req, res) => {
        await service.submit(req.body as CommercialInquiryRequest);
        sendReceived(res, COMMERCIAL_INQUIRY_HTTP_STATUS.created);
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/commercial-inquiries",
      surface: "admin",
      middlewares: [validateQuery(CommercialInquiryListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.list(res.locals.query as CommercialInquiryListQuery));
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/commercial-inquiries/:id",
      surface: "admin",
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await service.detail(requireSession(res), id(req)));
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/commercial-inquiries/:id/read",
      surface: "admin",
      body: CommercialInquiryMarkReadSchema,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        const body = req.body as CommercialInquiryMarkRead;
        sendResponse(
          res,
          200,
          await service.act(requireSession(res), id(req), "mark_read", body.note),
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/commercial-inquiries/:id/archive",
      surface: "admin",
      body: CommercialInquiryArchiveSchema,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        const body = req.body as CommercialInquiryArchive;
        sendResponse(
          res,
          200,
          await service.act(requireSession(res), id(req), "archive", body.note),
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/commercial-inquiries/:id/unarchive",
      surface: "admin",
      body: CommercialInquiryUnarchiveSchema,
      middlewares: [idParam],
      handler: catchAsync(async (req, res) => {
        const body = req.body as CommercialInquiryUnarchive;
        sendResponse(
          res,
          200,
          await service.act(requireSession(res), id(req), "unarchive", body.note),
        );
      }),
    });
}
