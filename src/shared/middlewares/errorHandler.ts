import { ErrorCodeSchema, type ErrorCode } from "@smartprop/shared";
import type { ErrorRequestHandler, Request, RequestHandler } from "express";
import { ZodError } from "zod";
import { AppError, type ErrorDetail } from "../errors/AppError.js";
import { CodedError } from "../http/errors.js";
import { type Clock, systemClock } from "../errorlog/clock.js";
import {
  databaseErrorInfo,
  describeDatabaseError,
  stackWithoutMessage,
} from "../errorlog/db-error.js";
import type { ErrorRecorder } from "../errorlog/errorlog.service.js";
import {
  clipStackForFingerprint,
  computeFingerprint,
  normalizeRoute,
} from "../errorlog/fingerprint.js";
import { getContext } from "../tenancy/context.js";

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new CodedError("Recurso no encontrado", 404, "NOT_FOUND"));
};

/** Mensajes fijos que un 5xx puede mostrar tal cual (no llevan datos). El resto es generico. */
const ALLOWED_5XX_MESSAGES: ReadonlySet<string> = new Set(["Servicio no disponible"]);
const GENERIC_5XX_MESSAGE = "Error interno del servidor";

/** Un mismo error (tenant + fingerprint) se escribe como maximo una vez por este tiempo y por proceso. */
const DEFAULT_RECORD_DEDUPE_MS = 60_000;
/** Fingerprints distintos que un tenant puede registrar por hora y por proceso. */
const DEFAULT_MAX_FINGERPRINTS_PER_TENANT_PER_HOUR = 50;
const HOUR_MS = 3_600_000;
/** Tope de entradas de las tablas en memoria (acota la memoria ante un atacante). */
const MAX_TRACKED_ENTRIES = 5_000;
/** Un segmento de montaje estatico: minusculas y guiones (o v1, v2). Cualquier otra cosa es un parametro. */
const STATIC_SEGMENT = /^(?:v\d{1,2}|[a-z][a-z-]{0,30})$/;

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

const staticOrParam = (segment: string): string =>
  segment.startsWith(":") || STATIC_SEGMENT.test(segment) ? segment : ":param";

/**
 * Ruta SIN valores variables, para que un atacante no pueda generar fingerprints ilimitados:
 * - Con el patron de Express resuelto (`/properties/:id`): el patron, mas el prefijo de montaje, donde
 *   todo segmento que no sea estatico (minusculas y guiones) se reemplaza por `:param`.
 * - Sin patron (error antes de resolver la ruta, o ruta inexistente): solo el primer segmento y `/*`.
 */
export function routeOf(req: Pick<Request, "originalUrl" | "route">): string {
  const actual = req.originalUrl.split(/[?#]/, 1)[0] ?? "";
  const actualSegments = actual.split("/").filter(Boolean);
  const pattern: unknown = req.route?.path;
  if (typeof pattern === "string" && pattern.startsWith("/") && !pattern.includes("*")) {
    // Al llegar al errorHandler `baseUrl` ya se reinicio: el prefijo de montaje se recupera de la URL
    // original, que termina en los segmentos del patron del route.
    const patternSegments = pattern.split("/").filter(Boolean);
    if (patternSegments.length <= actualSegments.length) {
      const prefix = actualSegments
        .slice(0, actualSegments.length - patternSegments.length)
        .map(staticOrParam);
      return normalizeRoute(`/${[...prefix, ...patternSegments].join("/")}`);
    }
  }
  const first = actualSegments[0];
  return first === undefined ? "/*" : `/${staticOrParam(first)}/*`;
}

/**
 * Limita lo que un proceso escribe en `ErrorLog`: (1) dedupe en memoria por clave de error, (2) tope de
 * fingerprints distintos por tenant y por hora. Un 5xx repetido (o provocado a proposito) no genera una
 * escritura a la base por request. El conteo exacto de repeticiones se pierde mientras dura la
 * supresion: lo que importa es que el error exista y se avise una vez.
 */
class RecordGate {
  private readonly lastWritten = new Map<string, number>();
  private readonly tenantWindows = new Map<string, { startedAt: number; seen: Set<string> }>();

  constructor(
    private readonly dedupeMs: number,
    private readonly maxPerTenantHour: number,
  ) {}

  allow(tenantId: string | null, fingerprint: string, nowMs: number): boolean {
    const scope = tenantId ?? "-";
    const key = `${scope}|${fingerprint}`;
    const last = this.lastWritten.get(key);
    if (last !== undefined && nowMs - last < this.dedupeMs) return false;

    let window = this.tenantWindows.get(scope);
    if (!window || nowMs - window.startedAt >= HOUR_MS) {
      window = { startedAt: nowMs, seen: new Set() };
      this.tenantWindows.set(scope, window);
    }
    if (!window.seen.has(fingerprint) && window.seen.size >= this.maxPerTenantHour) return false;
    window.seen.add(fingerprint);

    this.lastWritten.delete(key);
    this.lastWritten.set(key, nowMs);
    this.prune(nowMs);
    return true;
  }

  private prune(nowMs: number): void {
    if (this.lastWritten.size > MAX_TRACKED_ENTRIES) {
      for (const [key, at] of this.lastWritten) {
        if (nowMs - at >= this.dedupeMs) this.lastWritten.delete(key);
      }
      // Si sigue lleno (ataque sostenido), se descartan las mas viejas (orden de insercion).
      for (const key of this.lastWritten.keys()) {
        if (this.lastWritten.size <= MAX_TRACKED_ENTRIES) break;
        this.lastWritten.delete(key);
      }
    }
    if (this.tenantWindows.size > MAX_TRACKED_ENTRIES) {
      for (const [scope, window] of this.tenantWindows) {
        if (nowMs - window.startedAt >= HOUR_MS) this.tenantWindows.delete(scope);
      }
    }
  }
}

export interface ErrorHandlerOptions {
  /** El stack solo se devuelve con `development` (nunca con `test` ni `production`). */
  nodeEnv?: "development" | "production" | "test";
  /** Registro nativo de errores 5xx. Si falta, solo se loguea tipo y ruta. */
  errorLog?: ErrorRecorder;
  /** Un mismo error se escribe como maximo una vez por este tiempo y por proceso (0 = sin dedupe). */
  recordDedupeMs?: number;
  /** Fingerprints distintos por tenant, por hora y por proceso. */
  maxFingerprintsPerTenantPerHour?: number;
  clock?: Clock;
}

/**
 * Traduce cualquier error a la forma estandar (L01).
 * - 5xx: mensaje generico siempre (salvo una lista corta de mensajes fijos); nunca detalles internos.
 * - Validacion Zod: 422 con el detalle por campo.
 * - Los 5xx se registran en `ErrorLog` (sin datos personales) y en pino solo con tipo y ruta. La respuesta
 *   NO espera la escritura (segundo plano) y un fallo al registrar nunca la cambia. Con dedupe y topes por
 *   tenant (ver `RecordGate`).
 * - Errores de base de datos (Sequelize/pg): del mensaje original no se guarda nada; solo SQLSTATE,
 *   constraint, tabla y columna.
 */
export function createErrorHandler(options: ErrorHandlerOptions = {}): ErrorRequestHandler {
  const exposeStack = options.nodeEnv === "development";
  const { errorLog } = options;
  const clock = options.clock ?? systemClock;
  const gate = new RecordGate(
    options.recordDedupeMs ?? DEFAULT_RECORD_DEDUPE_MS,
    options.maxFingerprintsPerTenantPerHour ?? DEFAULT_MAX_FINGERPRINTS_PER_TENANT_PER_HOUR,
  );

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

    // El contexto se lee ANTES de responder (la respuesta termina la transaccion del request).
    const context = getContext();
    // El tenant sale del contexto del request (sesion o firma), nunca del cliente.
    const tenantId = context?.kind === "tenant" ? context.tenantId : null;

    // La respuesta sale ya: el registro se hace en segundo plano y nunca la demora ni la cambia.
    respond();
    if (!errorLog) return;

    const dbInfo = databaseErrorInfo(error);
    let stack: string | null = null;
    if (error instanceof Error) stack = dbInfo ? stackWithoutMessage(error) : (error.stack ?? null);
    // El stack se recorta ANTES del fingerprint: el costo no depende del tamano que mande un atacante.
    const fingerprint = computeFingerprint({
      errorType: errorName,
      stack: clipStackForFingerprint(stack),
      route,
    });
    if (!gate.allow(tenantId, fingerprint, clock.now().getTime())) return;

    // Los errores de base de datos ni siquiera llevan su mensaje (puede repetir el valor rechazado).
    let recordedMessage = "Error no estandar";
    if (error instanceof Error) {
      recordedMessage = dbInfo ? describeDatabaseError(dbInfo) : error.message;
    }
    try {
      errorLog
        .recordError({
          source: "api",
          errorType: errorName,
          message: recordedMessage,
          stack,
          route,
          method: req.method,
          tenantId,
        })
        .catch(() => undefined);
    } catch {
      // Un registrador que lanza de forma sincrona tampoco afecta a la respuesta.
    }
  };
}
