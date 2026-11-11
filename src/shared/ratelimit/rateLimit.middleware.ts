import type { ErrorCode } from "@smartprop/shared";
import { isIPv4, isIPv6 } from "node:net";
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

/** Cuatro grupos de 16 bits de una IPv6 = el prefijo /64 (la red de un abonado; ver `rateLimitIp`). */
const IPV6_PREFIX_GROUPS = 4;

function ipv6Groups(address: string): number[] | undefined {
  let text = address;
  // Cola IPv4 embebida (`::ffff:203.0.113.5`): se convierte a dos grupos hexadecimales.
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (isIPv4(tail)) {
    const [a, b, c, d] = tail.split(".").map(Number) as [number, number, number, number];
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string): string[] => (part === "" ? [] : part.split(":"));
  const head = parse(halves[0] ?? "");
  const rest = halves.length === 2 ? parse(halves[1] ?? "") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest];
  const numbers = groups.map((group) => Number.parseInt(group, 16));
  return numbers.length === 8 && numbers.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff)
    ? numbers
    : undefined;
}

/**
 * IP a usar como clave de rate limit. IPv4 tal cual. IPv6 se agrupa por /64: un abonado recibe un /64
 * entero, asi que limitar por direccion completa le permite rotar billones de direcciones y esquivar el
 * limite. Una IPv6 mapeada a IPv4 (`::ffff:a.b.c.d`) se trata como la IPv4. Si el formato no se
 * reconoce se devuelve el texto original (se limita igual; nunca se deja sin clave).
 */
export function rateLimitIp(ip: string | undefined): string | undefined {
  if (!ip) return undefined;
  const address = ip.split("%", 1)[0]!.toLowerCase();
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return address;
  const groups = ipv6Groups(address);
  if (!groups) return address;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return `${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`;
  }
  return `${groups
    .slice(0, IPV6_PREFIX_GROUPS)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

/**
 * Clave por IP del cliente. La IP solo se usa para derivar el hash; no se guarda ni se loguea.
 * `resolveIp` permite usar la IP firmada por el servidor de SmartProp (ver `shared/http/client-ip`);
 * por defecto es `req.ip`.
 */
export function ipKey(
  scope: string,
  resolveIp: (req: Request) => string | undefined = (req) => req.ip,
): (req: Request) => RateLimitKey[] {
  return (req) => [{ scope, value: rateLimitIp(resolveIp(req)) }];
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
