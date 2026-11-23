import {
  CheckoutRequestSchema,
  PaymentListQuerySchema,
  type CheckoutRequest,
  type PaymentListQuery,
  type UserRole,
} from "@smartprop/shared";
import type { RequestHandler } from "express";
import type { Sequelize } from "sequelize";
import {
  MercadoPagoRejectedError,
  MercadoPagoUnavailableError,
  verifyMercadoPagoSignature,
  type MercadoPagoClient,
} from "../../integrations/mercadopago/index.js";
import type { Clock } from "../../shared/clock/index.js";
import type { ErrorRecorder } from "../../shared/errorlog/index.js";
import { CodedError, unauthorized } from "../../shared/http/errors.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { sessionRateLimits, validateQuery } from "../catalog/catalog.http.js";
import { BILLING_SCOPES, resolveBillingConfig, type BillingConfig } from "./billing.config.js";
import { createCheckoutService } from "./billing.checkout.service.js";
import { createBillingPanelService } from "./billing.panel.service.js";
import { createPaymentsService } from "./billing.payments.service.js";
import { createWebhookService } from "./billing.webhook.service.js";

export interface BillingModuleDeps {
  sequelize: Sequelize;
  clock: Clock;
  limiter: RateLimiter;
  /** Mercado Pago real o falso. */
  provider: MercadoPagoClient;
  /** Secretos de la firma del webhook (el vigente y, en una rotacion, el anterior). */
  webhookSecrets: readonly string[];
  config?: Partial<BillingConfig> | undefined;
  errorLog?: ErrorRecorder | undefined;
  logger?: RunnerLogger | undefined;
}

/** Cobran y cambian de plan solo el dueño y el admin (D10); el agente no ve facturacion. */
const BILLING_ROLES: readonly UserRole[] = ["owner", "admin"];
/** Un `ts` de la firma a mas de 5 minutos del reloj del servidor se rechaza (401), aunque el HMAC sea valido. */
export const WEBHOOK_TS_TOLERANCE_SECONDS = 300;
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/**
 * Verificacion de la firma `x-signature` de Mercado Pago (SEC-03), ANTES de cualquier otra cosa. Falla cerrado: sin
 * secreto, sin firma, con una firma mal formada, de otro secreto o con datos que inyectan campos al texto firmado, la
 * respuesta es siempre la misma 401 (no revela cual de las condiciones fallo). `data.id` sale de la URL (lo que firma
 * Mercado Pago), no del cuerpo.
 */
export function createWebhookVerifier(
  secrets: readonly string[],
  clock: Clock,
  toleranceSeconds = WEBHOOK_TS_TOLERANCE_SECONDS,
): RequestHandler {
  return (req, _res, next) => {
    const dataId = req.query["data.id"];
    const valid = verifyMercadoPagoSignature({
      secrets,
      header: req.get("x-signature"),
      requestId: req.get("x-request-id"),
      freshness: { now: clock.now(), toleranceSeconds },
      dataId: typeof dataId === "string" ? dataId : null,
    });
    next(valid ? undefined : unauthorized());
  };
}

/**
 * Facturacion (M8-03): rutas del panel de P8 (`/billing/*`, dueño y admin, exentas del bloqueo por falta de pago: el
 * panel bloqueado solo puede llegar a pagar) y el webhook de Mercado Pago (superficie `webhook`: sin sesion ni firma del
 * sitio; la firma del origen y la consulta del pago a su API son su unica credencial).
 */
export function registerBillingRoutes(registry: RouteRegistry, deps: BillingModuleDeps): void {
  const config = resolveBillingConfig(deps.config);
  const { clock, limiter, provider, logger } = deps;
  const panel = createBillingPanelService({ clock, sequelize: deps.sequelize });
  const checkout = createCheckoutService({ provider, clock, config, logger });
  const payments = createPaymentsService({
    sequelize: deps.sequelize,
    clock,
    provider,
    errorLog: deps.errorLog,
    logger,
  });
  const webhooks = createWebhookService({ payments, provider, limiter, config, logger });

  const readLimits = sessionRateLimits(
    limiter,
    {
      tenant: {
        scope: BILLING_SCOPES.readTenant,
        limit: config.readPerTenantPerMinute,
        windowMs: MINUTE_MS,
      },
      user: {
        scope: BILLING_SCOPES.readUser,
        limit: Math.ceil(config.readPerTenantPerMinute / 2),
        windowMs: MINUTE_MS,
      },
    },
    true,
  );
  const checkoutLimits = sessionRateLimits(
    limiter,
    {
      tenant: {
        scope: BILLING_SCOPES.checkoutTenant,
        limit: config.checkoutPerTenantPerHour,
        windowMs: HOUR_MS,
      },
      user: {
        scope: BILLING_SCOPES.checkoutUser,
        limit: config.checkoutPerUserPerHour,
        windowMs: HOUR_MS,
      },
    },
    false,
  );

  registry
    .defineRoute({
      method: "get",
      path: "/api/v1/billing/subscription",
      surface: "panel",
      roles: BILLING_ROLES,
      subscription: "exempt",
      lists: "Subscription",
      middlewares: readLimits,
      handler: catchAsync(async (_req, res) => {
        requireSession(res);
        sendResponse(res, 200, await panel.subscription());
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/billing/payments",
      surface: "panel",
      roles: BILLING_ROLES,
      subscription: "exempt",
      lists: "Payment",
      middlewares: [...readLimits, validateQuery(PaymentListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await panel.payments(res.locals.query as PaymentListQuery));
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/billing/plans",
      surface: "panel",
      roles: BILLING_ROLES,
      subscription: "exempt",
      middlewares: readLimits,
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await panel.plans());
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/billing/checkout",
      surface: "panel",
      roles: BILLING_ROLES,
      subscription: "exempt",
      body: CheckoutRequestSchema,
      middlewares: checkoutLimits,
      handler: catchAsync(async (req, res) => {
        const dto = await checkout.checkout(requireSession(res), req.body as CheckoutRequest);
        sendResponse(res, 201, dto);
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/webhooks/mercadopago",
      surface: "webhook",
      verify: createWebhookVerifier(deps.webhookSecrets, clock),
      rateLimit: {
        scope: BILLING_SCOPES.webhookIp,
        limit: config.webhookIpPerMinute,
        windowMs: MINUTE_MS,
      },
      handler: catchAsync(async (req, res) => {
        const dataId = req.query["data.id"];
        try {
          const result = await webhooks.handle(
            req.body,
            typeof dataId === "string" ? dataId : null,
          );
          sendResponse(res, 200, result);
        } catch (error) {
          // Mercado Pago no respondio (o rechazo la consulta): 503 para que reintente. Nada se aplico.
          if (
            error instanceof MercadoPagoUnavailableError ||
            error instanceof MercadoPagoRejectedError
          ) {
            throw new CodedError("Servicio no disponible", 503, "SERVICE_UNAVAILABLE");
          }
          throw error;
        }
      }),
    });
}
