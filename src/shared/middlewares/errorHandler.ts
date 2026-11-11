import { ErrorCodeSchema, type ErrorCode } from "@smartprop/shared";
import type { ErrorRequestHandler, Request, RequestHandler } from "express";
import { ZodError } from "zod";
import { AppError, type ErrorDetail } from "../errors/AppError.js";
import { normalizeRoute } from "../errorlog/fingerprint.js";
import type { ErrorRecorder } from "../errorlog/errorlog.service.js";
import { getContext } from "../tenancy/context.js";

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new AppError("Recurso no encontrado", 404));
};

/** Mensajes fijos que un 5xx puede mostrar tal cual (no llevan datos). El resto es generico. */
const ALLOWED_5XX_MESSAGES: ReadonlySet<string> = new Set(["Servicio no disponible"]);
const GENERIC_5XX_MESSAGE = "Error interno del servidor";

/** Tiempo maximo que la respuesta espera al registro del error. */
const RECORD_TIMEOUT_MS = 2_000;

function hasHttpStatus(error: unknown): error is { status: number } {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number" &&
    error.status >= 400 &&
    error.status < 500
  );
}

function errorCodeOf(error: unknown): ErrorCode | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const parsed = ErrorCodeSchema.safeParse(error.code);
  return parsed.success ? parsed.data : undefined;
}

function retryAfterOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("retryAfterSeconds" in error)) {
    return undefined;
  }
  const value = error.retryAfterSeconds;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.ceil(value)
    : undefined;
}

/** Patron de la ruta (`/properties/:id`) si Express la resolvio; si no, la ruta sin IDs ni query. */
function routeOf(req: Request): string {
  const actual = req.originalUrl.split(/[?#]/, 1)[0] ?? "";
  const pattern: unknown = req.route?.path;
  if (typeof pattern === "string" && pattern.startsWith("/") && !pattern.includes("*")) {
    // Al llegar al errorHandler `baseUrl` ya se reinicio: el prefijo de montaje se recupera de la URL
    // original, que termina en los segmentos del patron del route.
    const actualSegments = actual.split("/").filter(Boolean);
    const patternSegments = pattern.split("/").filter(Boolean);
    if (patternSegments.length <= actualSegments.length) {
      const prefix = actualSegments.slice(0, actualSegments.length - patternSegments.length);
      return normalizeRoute(`/${[...prefix, ...patternSegments].join("/")}`);
    }
  }
  return normalizeRoute(actual);
}

async function withTimeout(task: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref();
  });
  try {
    await Promise.race([task.then(() => undefined), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface ErrorHandlerOptions {
  /** El stack solo se devuelve con `development` (nunca con `test` ni `production`). */
  nodeEnv?: "development" | "production" | "test";
  /** Registro nativo de errores 5xx. Si falta, solo se loguea tipo y ruta. */
  errorLog?: ErrorRecorder;
}

/**
 * Traduce cualquier error a la forma estandar (L01).
 * - 5xx: mensaje generico siempre (salvo una lista corta de mensajes fijos); nunca detalles internos.
 * - Validacion Zod: 422 con el detalle por campo.
 * - Los 5xx se registran en `ErrorLog` (sin datos personales) y en pino solo con tipo y ruta. Un fallo al
 *   registrar nunca cambia la respuesta.
 */
export function createErrorHandler(options: ErrorHandlerOptions = {}): ErrorRequestHandler {
  const exposeStack = options.nodeEnv === "development";
  const { errorLog } = options;

  return (error: unknown, req, res, _next) => {
    let statusCode = 500;
    let message = GENERIC_5XX_MESSAGE;
    let errors: ErrorDetail[] | undefined;
    let code: ErrorCode | undefined;

    if (error instanceof AppError) {
      statusCode = error.statusCode;
      message = error.message;
      errors = error.errors;
      code = errorCodeOf(error);
    } else if (error instanceof ZodError) {
      statusCode = 422;
      message = "Datos invalidos";
      code = "VALIDATION_ERROR";
      errors = error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      }));
    } else if (hasHttpStatus(error)) {
      // Errores del parser de Express (JSON malformado, payload demasiado grande, etc.).
      statusCode = error.status;
      message = "Solicitud invalida";
    }

    const isServerError = statusCode >= 500;
    if (isServerError) {
      if (!ALLOWED_5XX_MESSAGES.has(message)) message = GENERIC_5XX_MESSAGE;
      errors = undefined;
      code = undefined;
    }

    const respond = (): void => {
      const body: Record<string, unknown> = {
        status: isServerError ? "error" : "fail",
        message,
      };
      if (code) body.code = code;
      if (errors) body.errors = errors;
      if (exposeStack && isServerError && error instanceof Error) body.stack = error.stack;
      const retryAfter = retryAfterOf(error);
      if (retryAfter !== undefined && !res.headersSent) res.setHeader("Retry-After", retryAfter);
      res.status(statusCode).json(body);
    };

    if (!isServerError) {
      respond();
      return;
    }

    const route = routeOf(req);
    const errorName = error instanceof Error ? error.name : "unknown";
    // Solo tipo de error y ruta normalizada: sin mensaje, body, query ni datos personales.
    req.log?.error({ errorName, route }, "unhandled error");

    const context = getContext();
    const record = errorLog
      ? errorLog.recordError({
          source: "api",
          errorType: errorName,
          message: error instanceof Error ? error.message : "Error no estandar",
          stack: error instanceof Error ? (error.stack ?? null) : null,
          route,
          method: req.method,
          // El tenant sale del contexto del request (sesion o firma), nunca del cliente.
          tenantId: context?.kind === "tenant" ? context.tenantId : null,
        })
      : Promise.resolve();

    withTimeout(record, RECORD_TIMEOUT_MS)
      .catch(() => undefined)
      .then(respond)
      .catch(() => undefined);
  };
}
