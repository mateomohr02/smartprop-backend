import type { ErrorCode } from "@smartprop/shared";
import type { Request, RequestHandler } from "express";
import { AppError } from "../errors/AppError.js";
import type { RateLimiter } from "./rate-limiter.js";

/** 429 con `code: RATE_LIMITED` y `Retry-After` (lo traduce el errorHandler). */
export class RateLimitedError extends AppError {
  readonly code: ErrorCode = "RATE_LIMITED";
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super("Demasiados intentos. Intente de nuevo mas tarde.", 429);
    this.name = "RateLimitedError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface RateLimitKey {
  scope: string;
  /** Valor a hashear (IP, email normalizado). Se descarta si es vacio: esa clave no se limita. */
  value: string | undefined;
}

export interface RateLimitOptions {
  limiter: RateLimiter;
  limit: number;
  windowMs: number;
  /**
   * Claves a consumir en cada request. Se evaluan antes que cualquier busqueda de usuario, asi que
   * el limite se aplica igual a emails que existen y que no. Si alguna se agota, responde 429.
   */
  keys: (req: Request) => RateLimitKey[];
  /**
   * Si el almacen falla: `false` (por defecto) delega el error al errorHandler (5xx, falla cerrado);
   * `true` deja pasar el request (solo para limites que protegen recursos, no credenciales).
   */
  failOpen?: boolean;
}

/** Clave por IP del cliente. La IP solo se usa para derivar el hash; no se guarda ni se loguea. */
export function ipKey(scope: string): (req: Request) => RateLimitKey[] {
  return (req) => [{ scope, value: req.ip }];
}

/**
 * Middleware de rate limit (T7). Ejecutarlo ANTES de cualquier busqueda de usuario y de la
 * transaccion de tenant. Los contadores se escriben aparte de la transaccion del request.
 */
export function rateLimit(options: RateLimitOptions): RequestHandler {
  const { limiter, limit, windowMs, keys, failOpen = false } = options;

  return (req, res, next) => {
    const active = keys(req).filter(
      (key): key is { scope: string; value: string } => !!key.value && key.value.length > 0,
    );
    Promise.all(active.map((key) => limiter.consume({ ...key, limit, windowMs }))).then(
      (results) => {
        const blocked = results.filter((result) => !result.allowed);
        if (blocked.length === 0) {
          next();
          return;
        }
        const retryAfter = Math.max(...blocked.map((result) => result.retryAfter));
        res.setHeader("Retry-After", String(retryAfter));
        next(new RateLimitedError(retryAfter));
      },
      (error: unknown) => (failOpen ? next() : next(error)),
    );
  };
}
