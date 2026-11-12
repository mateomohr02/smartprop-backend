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
  /**
   * Con `allowed = false`: segundos EXACTOS hasta que un pedido nuevo seria aceptado (sin otro trafico de por
   * medio), minimo 1 y SIN tope (puede superar una ventana). Con `allowed = true`: segundos que faltan para que termine la
   * ventana actual (solo informativo).
   */
  retryAfter: number;
}

/** Entrada de la decision de ventana deslizante (D21.2). Todo en enteros: sin errores de coma flotante. */
export interface SlidingInput {
  limit: number;
  windowMs: number;
  /** Milisegundos transcurridos desde el inicio de la ventana actual (0 <= elapsedMs < windowMs). */
  elapsedMs: number;
  /** Intentos de la ventana actual, INCLUIDO el que se esta evaluando. */
  current: number;
  /** Intentos de la ventana anterior. */
  previous: number;
}

/**
 * Contador ponderado de dos ventanas (D21.2): `peso = actual + anterior x (1 - transcurrido / ventana)`.
 * Se acepta si `peso <= limite`. Se compara multiplicando todo por la ventana (enteros).
 *
 * `retryAfter` (cuando se rechaza) es el primer instante en que un pedido NUEVO (que tambien suma 1 a su
 * ventana) quedaria dentro del limite, suponiendo que nadie mas consume: dentro de la ventana actual si el
 * peso de la anterior alcanza a bajar, o en la ventana siguiente (donde el contador actual es solo ese
 * pedido y la actual pasa a ser la anterior). Los contadores se acotan en `limit + 1`, asi que dentro de la
 * ventana actual un contador saturado no baja: la espera llega a la ventana siguiente. Es exacto respecto del estado guardado (contadores acotados en
 * `limit + 1`) y no se topa: puede superar una ventana.
 */
export function evaluateSliding(input: SlidingInput): ConsumeResult {
  const { limit, windowMs: w, elapsedMs: e, current, previous } = input;
  const cap = limit + 1;
  const scaled = current * w + previous * (w - e);
  const allowed = scaled <= limit * w;
  const windowEndSeconds = Math.max(1, Math.ceil((w - e) / 1000));
  if (allowed) {
    return {
      allowed,
      remaining: Math.floor((limit * w - scaled) / w),
      retryAfter: windowEndSeconds,
    };
  }

  let waitMs: number | undefined;
  // (a) dentro de la ventana actual: el pedido nuevo sumaria uno mas (acotado) y la anterior pesa menos.
  const next = Math.min(current + 1, cap);
  if (previous > 0 && limit - next >= 0) {
    const s = Math.max(0, w - e - Math.floor(((limit - next) * w) / previous));
    if (s < w - e) waitMs = s;
  }
  // (b) en la ventana siguiente: el pedido nuevo es el unico de su ventana y la actual pasa a ser la anterior.
  if (waitMs === undefined) {
    const carried = Math.min(current, cap);
    const x = Math.max(0, w - Math.floor(((limit - 1) * w) / carried));
    waitMs = w - e + x;
  }
  const retryAfter = Math.max(1, Math.ceil(waitMs / 1000));
  return { allowed, remaining: 0, retryAfter };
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
 * Limitador de ventana deslizante (contador ponderado de dos ventanas, D21.2) sobre `LoginRateLimit` (tabla
 * global sin RLS, solo hashes). Las ventanas estan alineadas al reloj, asi que la anterior es la fila
 * `windowStart - windowMs`: no hace falta guardarla aparte. El contador es un UPSERT atomico (y la lectura de
 * la ventana anterior va en la misma sentencia): bajo concurrencia nunca se supera el limite. Escribe fuera de
 * la transaccion del request a proposito: un login fallido termina en rollback y no debe borrar su propio
 * intento. La retencion de la limpieza (24 h) debe superar dos ventanas.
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
      // Cada contador se acota en limit + 1: un atacante no infla la tabla ni el entero.
      const { current, previous } = await repository.incrementWindow({
        keyHash: hashRateLimitKey(salt, scope, value),
        windowStart: new Date(windowStartMs),
        previousWindowStart: new Date(windowStartMs - windowMs),
        now,
        cap: limit + 1,
      });
      return evaluateSliding({
        limit,
        windowMs,
        elapsedMs: now.getTime() - windowStartMs,
        current,
        previous: Math.min(previous, limit + 1),
      });
    },

    async reset(scope, value) {
      await repository.deleteByKeyHash(hashRateLimitKey(salt, scope, value));
    },

    async cleanupExpired(retentionMs = RATE_LIMIT_RETENTION_MS) {
      return repository.deleteWindowsBefore(new Date(clock.now().getTime() - retentionMs));
    },
  };
}
