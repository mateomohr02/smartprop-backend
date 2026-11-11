import type { Request } from "express";
import { CLIENT_IP_HEADERS, type ClientIpResolver } from "../../shared/http/client-ip.js";

/**
 * Observabilidad tecnica de `auth` SIN datos personales: solo CONTEOS en memoria (por proceso) y, como mucho,
 * una linea de log de nivel info con el nombre del evento y el total. Nunca IP, email, token ni cabeceras.
 *
 * - `refresh.race`: refresh rotado que se presenta de nuevo dentro de la ventana de gracia (carrera legitima
 *   de dos pedidos del mismo navegador). Un usuario con muchas carreras suele indicar que el servidor de
 *   SmartProp no serializa los refresh. Se cuenta por usuario (id interno), con tope de usuarios distintos.
 * - `clientIp.invalid`: pedidos con alguna cabecera `X-SP-Client-*` presente pero que no valida (firma mala,
 *   vencida, IP invalida o incompleta). Sube si la clave del servidor de SmartProp no coincide o si alguien
 *   falsifica las cabeceras.
 */
export interface AuthObservability {
  /** Registra una carrera de refresh del usuario. */
  recordRefreshRace(userId: string): void;
  /** Registra un pedido con cabeceras `X-SP-Client-*` presentes pero invalidas. */
  recordInvalidClientIpHeaders(): void;
  snapshot(): AuthObservabilitySnapshot;
}

export interface AuthObservabilitySnapshot {
  refreshRaceTotal: number;
  /** Carreras por usuario (los de mas carreras primero); acotado a `MAX_TRACKED_USERS`. */
  refreshRaceByUser: ReadonlyArray<{ userId: string; count: number }>;
  /** Carreras de usuarios que no entraron en la tabla por estar llena. */
  refreshRaceUntracked: number;
  invalidClientIpHeadersTotal: number;
}

/** Tope de usuarios distintos que se siguen en memoria (acota la memoria ante un volumen anomalo). */
export const MAX_TRACKED_USERS = 1_000;
/** Se loguea la primera ocurrencia y luego cada tantas: evita inundar el log. */
const LOG_EVERY = 100;

/** Lo minimo que se necesita de un logger (pino lo cumple). */
export interface InfoLogger {
  info(fields: Record<string, unknown>, message: string): void;
}

export function createAuthObservability(logger?: InfoLogger): AuthObservability {
  const raceByUser = new Map<string, number>();
  let raceTotal = 0;
  let raceUntracked = 0;
  let invalidTotal = 0;

  const shouldLog = (total: number): boolean => total === 1 || total % LOG_EVERY === 0;

  return {
    recordRefreshRace(userId) {
      raceTotal += 1;
      const current = raceByUser.get(userId);
      if (current !== undefined) raceByUser.set(userId, current + 1);
      else if (raceByUser.size < MAX_TRACKED_USERS) raceByUser.set(userId, 1);
      else raceUntracked += 1;
      if (shouldLog(raceTotal)) logger?.info({ event: "refresh.race", total: raceTotal }, "auth");
    },
    recordInvalidClientIpHeaders() {
      invalidTotal += 1;
      if (shouldLog(invalidTotal)) {
        logger?.info({ event: "clientip.invalid_headers", total: invalidTotal }, "auth");
      }
    },
    snapshot() {
      return {
        refreshRaceTotal: raceTotal,
        refreshRaceByUser: [...raceByUser.entries()]
          .map(([userId, count]) => ({ userId, count }))
          .sort((a, b) => b.count - a.count),
        refreshRaceUntracked: raceUntracked,
        invalidClientIpHeadersTotal: invalidTotal,
      };
    },
  };
}

/**
 * Envuelve al resolvedor de la IP firmada para contar los pedidos con cabeceras `X-SP-Client-*` presentes
 * pero invalidas. No cambia el resultado. Una cabecera presente se considera invalida cuando el resolvedor
 * NO devolvio la IP que ella declara (si la IP declarada coincide con la de la conexion el resultado es el
 * mismo valida o no, y no se cuenta: no hay efecto que observar).
 */
export function observeClientIp(
  resolve: ClientIpResolver,
  observability: Pick<AuthObservability, "recordInvalidClientIpHeaders">,
): ClientIpResolver {
  // El resolvedor se llama una vez por limite de IP de la ruta: se cuenta una sola vez por pedido.
  const counted = new WeakSet<Request>();
  return (req: Request) => {
    const result = resolve(req);
    const declared = req.get(CLIENT_IP_HEADERS.ip);
    const present =
      declared !== undefined ||
      req.get(CLIENT_IP_HEADERS.ts) !== undefined ||
      req.get(CLIENT_IP_HEADERS.sig) !== undefined;
    if (present && result !== declared && !counted.has(req)) {
      counted.add(req);
      observability.recordInvalidClientIpHeaders();
    }
    return result;
  };
}
