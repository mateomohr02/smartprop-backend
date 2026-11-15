import {
  PublicLeadBotSignalsSchema,
  TURNSTILE_TOKEN_MAX,
  isHoneypotTripped,
  type PublicLeadRequest,
} from "@smartprop/shared";
import type { RequestHandler, Response } from "express";
import type { TurnstileVerifier } from "../../integrations/turnstile/index.js";
import { validationError } from "../../shared/http/errors.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import {
  rateLimit,
  rateLimitIp,
  RateLimitedError,
  type RateLimiter,
} from "../../shared/ratelimit/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { canonicalEmailKey, canonicalPhoneKey } from "./leads.canonical.js";
import {
  LEADS_SCOPES,
  TURNSTILE_UNAVAILABLE_RETRY_AFTER_SECONDS,
  type LeadsConfig,
} from "./leads.config.js";

/**
 * Orden de L03 despues de la firma y de la transaccion de tenant (las arma el registro): honeypot -> rate limit
 * por IP del visitante -> Turnstile -> validacion Zod -> rate limit por contacto. Los guardas de bot corren ANTES
 * de validar el formulario: una sospecha de bot responde 200 simulado, NUNCA un error de validacion (D15 punto 4).
 */

const HOUR_MS = 3_600_000;

/**
 * Cuenta un rechazo del formulario en `MetricRejection` (M6-03). Solo tenant y motivo: nada del visitante. Nunca espera ni
 * falla (mejor esfuerzo): el sitio no se entera. Lo implementa el modulo `metrics` (acumulador con descarga periodica).
 */
export interface LeadRejectionSink {
  record(tenantId: string, reason: "lead_honeypot" | "lead_turnstile" | "lead_rate_limited"): void;
}

/**
 * Envuelve un limite de velocidad: si responde 429 (`RateLimitedError`), cuenta el rechazo y deja pasar el error igual.
 * Un fallo del almacen de contadores (5xx) NO es un rechazo y no se cuenta.
 */
function countRateLimited(
  handler: RequestHandler,
  sink: LeadRejectionSink | undefined,
): RequestHandler {
  if (!sink) return handler;
  return (req, res, next) => {
    handler(req, res, (error?: unknown) => {
      if (error instanceof RateLimitedError && res.locals.site) {
        sink.record(res.locals.site.tenantId, "lead_rate_limited");
      }
      next(error);
    });
  };
}

/** Respuesta de exito del formulario. IDENTICA para una consulta guardada y una simulada: el bot no distingue por el cuerpo. */
export const RECEIVED_MESSAGE = "Consulta recibida.";

export function sendReceived(res: Response, status: 200 | 201): void {
  sendResponse(res, status, { received: true as const }, RECEIVED_MESSAGE);
}

/**
 * Exige la IP del visitante firmada (`x-sp-client-ip`, ya verificada con la firma HMAC): sin ella el limite por visitante
 * no se podria aplicar y NUNCA se saltea. Falta -> 422, como en la ingesta de metricas (una IP invalida la rechaza la
 * firma con 401). El sitio la toma del `cf-connecting-ip` que Cloudflare agrega y que su servidor verifica; NUNCA de un
 * `X-Forwarded-For`, que el visitante puede falsificar.
 */
export function requireSignedClientIp(): RequestHandler {
  return (req, _res, next) => {
    if (req.res?.locals.site?.clientIp === undefined) {
      next(validationError([{ field: "clientIp", message: "Falta la IP del visitante firmada" }]));
      return;
    }
    next();
  };
}

/**
 * Honeypot (campo oculto `website`): un humano lo deja vacio. Si trae algo, 200 simulado: no se guarda nada y
 * el bot no aprende que fue detectado. El rechazo se cuenta en `MetricRejection` (M6-03).
 */
export function honeypotGuard(sink?: LeadRejectionSink): RequestHandler {
  return (req, res, next) => {
    const body: unknown = req.body;
    const signals = PublicLeadBotSignalsSchema.safeParse(
      typeof body === "object" && body !== null ? body : {},
    );
    if (signals.success && isHoneypotTripped(signals.data.website)) {
      if (res.locals.site) sink?.record(res.locals.site.tenantId, "lead_honeypot");
      sendReceived(res, 200);
      return;
    }
    next();
  };
}

/**
 * Rate limit por IP del VISITANTE y tenant. La IP la manda el sitio dentro de la firma HMAC (`x-sp-client-ip`) y
 * ya la verifico `validateSiteSignature`: solo se usa en memoria para derivar el hash del contador (IPv6 por /64).
 * La IP es obligatoria (`requireSignedClientIp`). 429 con `Retry-After`.
 */
export function visitorRateLimit(
  limiter: RateLimiter,
  config: LeadsConfig,
  sink?: LeadRejectionSink,
): RequestHandler {
  return countRateLimited(
    rateLimit({
      limiter,
      limit: config.visitorIpPerHour,
      windowMs: HOUR_MS,
      keys: (req) => {
        const site = req.res?.locals.site;
        const ip = rateLimitIp(site?.clientIp);
        return [
          {
            scope: LEADS_SCOPES.visitorIp,
            value: site && ip ? `${site.tenantId}|${ip}` : undefined,
          },
        ];
      },
    }),
    sink,
  );
}

/**
 * Turnstile (invisible). Token ausente, mal formado o rechazado -> 200 simulado (igual que el honeypot).
 * Cloudflare caido o inalcanzable -> 503 `SERVICE_UNAVAILABLE` con `Retry-After`: el sitio muestra el fallback de
 * WhatsApp y telefono (D15 punto 8); no se deja pasar a nadie sin verificar. La respuesta 503 se escribe directo
 * (no pasa por `ErrorLog`): una caida de Cloudflare no es una falla de la API.
 */
export function turnstileGuard(
  verifier: TurnstileVerifier,
  sink?: LeadRejectionSink,
): RequestHandler {
  return catchAsync(async (req, res, next) => {
    const body: unknown = req.body;
    const raw =
      typeof body === "object" && body !== null
        ? (body as Record<string, unknown>).turnstileToken
        : undefined;
    const token =
      typeof raw === "string" && raw.length > 0 && raw.length <= TURNSTILE_TOKEN_MAX ? raw : null;
    const outcome = token === null ? "invalid" : await verifier.verify(token);
    if (outcome === "valid") {
      next();
      return;
    }
    if (outcome === "invalid") {
      if (res.locals.site) sink?.record(res.locals.site.tenantId, "lead_turnstile");
      sendReceived(res, 200);
      return;
    }
    res
      .status(503)
      .set("Retry-After", String(TURNSTILE_UNAVAILABLE_RETRY_AFTER_SECONDS))
      .json({ status: "error", message: "Servicio no disponible", code: "SERVICE_UNAVAILABLE" });
  });
}

/**
 * Rate limit por contacto (email y telefono, cada uno por separado) y tenant, DESPUES de validar: corta el
 * correo masivo a un tercero (la confirmacion sale hacia el email que escribio el visitante). 429 con `Retry-After`.
 */
export function contactRateLimits(
  limiter: RateLimiter,
  config: LeadsConfig,
  sink?: LeadRejectionSink,
): RequestHandler[] {
  const key = (field: "email" | "phone", scope: string) => (req: Parameters<RequestHandler>[0]) => {
    const tenantId = req.res?.locals.site?.tenantId;
    const body = req.body as Partial<PublicLeadRequest>;
    const raw = body[field];
    // Clave CANONICA: las variantes de formato de la misma persona comparten contador.
    const value = raw
      ? field === "email"
        ? canonicalEmailKey(raw)
        : canonicalPhoneKey(raw)
      : undefined;
    return [{ scope, value: tenantId && value ? `${tenantId}|${value}` : undefined }];
  };
  return (
    [
      ["email", LEADS_SCOPES.contactEmail],
      ["phone", LEADS_SCOPES.contactPhone],
    ] as const
  ).map(([field, scope]) =>
    countRateLimited(
      rateLimit({
        limiter,
        limit: config.contactPerHour,
        windowMs: HOUR_MS,
        keys: key(field, scope),
      }),
      sink,
    ),
  );
}
