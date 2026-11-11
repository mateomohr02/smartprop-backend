import { createHmac } from "node:crypto";
import type { Sequelize } from "sequelize";
import {
  createRateLimitRepository,
  type RateLimitRepository,
} from "../../db/repositories/rate-limit.repository.js";
import { type Clock, systemClock } from "../errorlog/clock.js";

/** Retencion de ventanas vencidas (modelo-datos.md: LoginRateLimit, 24 h). */
export const RATE_LIMIT_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Regla SEC-07: 10 intentos de login fallidos en 15 minutos bloquean la clave. */
export const LOGIN_RATE_LIMIT_DEFAULTS: { readonly limit: number; readonly windowMs: number } = {
  limit: 10,
  windowMs: 15 * 60 * 1000,
};

export interface ConsumeInput {
  /** Namespace del limitador (`login:email`, `login:ip`, `contact:ip`...): separa contadores. */
  scope: string;
  /** Email normalizado, IP u otra clave. Solo se usa para derivar el hash: nunca se guarda ni se loguea. */
  value: string;
  limit: number;
  windowMs: number;
}

export interface ConsumeResult {
  allowed: boolean;
  remaining: number;
  /** Segundos hasta que se reinicia la ventana (> 0 siempre; util para `Retry-After`). */
  retryAfter: number;
}

export interface RateLimiter {
  consume(input: ConsumeInput): Promise<ConsumeResult>;
  /** Borra los contadores de una clave (p. ej. el del email tras un login correcto). */
  reset(scope: string, value: string): Promise<void>;
  /** Elimina ventanas vencidas; lo invoca el worker. Devuelve cuantas filas borro. */
  cleanupExpired(retentionMs?: number): Promise<number>;
}

export interface RateLimiterOptions {
  /** Conexion del rol `app`. */
  sequelize: Sequelize;
  /** Solo para pruebas unitarias; por defecto usa `LoginRateLimit`. */
  repository?: RateLimitRepository;
  /** Sal de entorno: sin ella un email o IP podria recuperarse del hash por diccionario. */
  salt: string;
  clock?: Clock;
}

/** Clave de email para el limitador: mismo criterio que `emailNorm` (sin espacios, minusculas). */
export function normalizeEmailKey(email: string): string {
  return email.trim().normalize("NFKC").toLowerCase();
}

/** HMAC-SHA256 con sal de entorno. El namespace va dentro del hash: no hay colisiones entre limitadores. */
export function hashRateLimitKey(salt: string, scope: string, value: string): string {
  return createHmac("sha256", salt).update(`${scope}\u0000${value}`).digest("hex");
}

/**
 * Limitador de ventana fija sobre `LoginRateLimit` (tabla global sin RLS, solo hashes). El contador es
 * un UPSERT atomico: bajo concurrencia nunca se supera el limite. Escribe fuera de la transaccion del
 * request a proposito: un login fallido termina en rollback y no debe borrar su propio intento.
 */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
  const { salt } = options;
  const clock = options.clock ?? systemClock;
  const repository = options.repository ?? createRateLimitRepository(options.sequelize);
  if (salt.length < 16) throw new Error("La sal del rate limit debe tener al menos 16 caracteres");

  return {
    async consume({ scope, value, limit, windowMs }) {
      if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(windowMs) || windowMs < 1) {
        throw new RangeError("limit y windowMs deben ser enteros positivos");
      }
      const now = clock.now();
      const windowStartMs = Math.floor(now.getTime() / windowMs) * windowMs;
      // El contador se acota en limit + 1: un atacante no infla la tabla ni el entero.
      const attempts = await repository.incrementAttempts({
        keyHash: hashRateLimitKey(salt, scope, value),
        windowStart: new Date(windowStartMs),
        now,
        cap: limit + 1,
      });
      const retryAfter = Math.max(1, Math.ceil((windowStartMs + windowMs - now.getTime()) / 1000));
      return {
        allowed: attempts <= limit,
        remaining: Math.max(0, limit - attempts),
        retryAfter,
      };
    },

    async reset(scope, value) {
      await repository.deleteByKeyHash(hashRateLimitKey(salt, scope, value));
    },

    async cleanupExpired(retentionMs = RATE_LIMIT_RETENTION_MS) {
      return repository.deleteWindowsBefore(new Date(clock.now().getTime() - retentionMs));
    },
  };
}
