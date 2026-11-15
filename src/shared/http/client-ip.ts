import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { Request } from "express";
import type { Clock } from "../clock/index.js";

/**
 * IP real del visitante cuando llama el SERVIDOR de SmartProp (`apps/smartprop`, en Vercel).
 *
 * Detras de ese servidor todas las visitas llegan con la IP del servidor: los limites por IP (login, 2FA,
 * recuperacion, invitacion, refresh) se agotarian para toda la plataforma. El servidor de SmartProp manda
 * la IP del visitante firmada:
 *   X-SP-Client-Ip  = IP del visitante (v4 o v6)
 *   X-SP-Client-Ts  = epoch en segundos
 *   X-SP-Client-Sig = hex(HMAC-SHA256(SMARTPROP_SERVER_SECRET, `${ip}\n${ts}`))
 *
 * La API la acepta solo si la firma es valida y el `ts` esta dentro de la ventana (+-60 s por defecto).
 * Si falta, esta vencida o no valida, se IGNORA sin error y se usa `req.ip`. Quien falsifique los headers
 * (o `X-Forwarded-For`) sin la clave no gana nada: su cupo sigue siendo el de su conexion real.
 */
export const CLIENT_IP_HEADERS = {
  ip: "x-sp-client-ip",
  ts: "x-sp-client-ts",
  sig: "x-sp-client-sig",
} as const;

export const CLIENT_IP_TOLERANCE_SECONDS = 60;

const MAX_IP_LENGTH = 45;
const SIGNATURE_HEX = /^[0-9a-f]{64}$/i;
const TIMESTAMP = /^\d{1,12}$/;

/** Firma que el servidor de SmartProp debe mandar (la usan las pruebas y el cliente de referencia). */
export function signClientIp(secret: string, ip: string, timestampSeconds: number): string {
  return createHmac("sha256", secret).update(`${ip}\n${timestampSeconds}`).digest("hex");
}

export interface ClientIpResolverOptions {
  /** `secrets[0]` es la vigente; el resto solo verifica (rotacion con `SMARTPROP_SERVER_SECRET_PREVIOUS`). */
  secrets: readonly string[];
  clock: Clock;
  toleranceSeconds?: number;
}

export type ClientIpResolver = (req: Request) => string | undefined;

/**
 * Devuelve la IP firmada SOLO si la firma es valida y vigente; si no, `undefined` (nunca cae a `req.ip`). Es lo que usa el
 * contacto comercial (M10-02): ese endpoint solo lo llama el servidor de SmartProp, asi que una IP sin firma valida se rechaza
 * en vez de limitarse por la conexion del servidor (donde se agotaria el cupo de todos los visitantes).
 */
export function createVerifiedClientIpResolver(options: ClientIpResolverOptions): ClientIpResolver {
  const { secrets, clock } = options;
  const toleranceSeconds = options.toleranceSeconds ?? CLIENT_IP_TOLERANCE_SECONDS;
  if (secrets.some((secret) => secret.length < 32)) {
    throw new Error("El secreto del servidor de SmartProp debe tener al menos 32 caracteres");
  }

  return (req) => {
    if (secrets.length === 0) return undefined;
    const ip = req.get(CLIENT_IP_HEADERS.ip);
    const timestamp = req.get(CLIENT_IP_HEADERS.ts);
    const signature = req.get(CLIENT_IP_HEADERS.sig);
    if (!ip || !timestamp || !signature) return undefined;
    if (ip.length > MAX_IP_LENGTH || isIP(ip) === 0) return undefined;
    if (!TIMESTAMP.test(timestamp) || !SIGNATURE_HEX.test(signature)) return undefined;
    const skew = Math.abs(Math.floor(clock.now().getTime() / 1000) - Number(timestamp));
    if (skew > toleranceSeconds) return undefined;

    const given = Buffer.from(signature, "hex");
    let valid = false;
    // Se prueban todas las claves, sin cortar al primer acierto (tiempo constante respecto de cual valio).
    for (const secret of secrets) {
      const expected = Buffer.from(signClientIp(secret, ip, Number(timestamp)), "hex");
      if (timingSafeEqual(given, expected)) valid = true;
    }
    return valid ? ip : undefined;
  };
}

/**
 * Devuelve la funcion que da la IP a usar como clave de rate limit: la firmada si es valida, o `req.ip`.
 * Sin secretos configurados nunca acepta los headers.
 */
export function createClientIpResolver(options: ClientIpResolverOptions): ClientIpResolver {
  const verified = createVerifiedClientIpResolver(options);
  return (req) => verified(req) ?? req.ip;
}
