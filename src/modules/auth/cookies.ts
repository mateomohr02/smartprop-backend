import type { Request, Response } from "express";

/**
 * Cookies de sesion (arquitectura.md, limite 2). Las fija ESTA API en sus respuestas; las recibe el
 * servidor de SmartProp (`apps/smartprop`), que las reescribe para el navegador y manda cada una donde
 * corresponde (ver README del modulo). Todas: `HttpOnly; Secure; SameSite=Lax`. Los valores son
 * base64url / UUID / numeros, asi que no necesitan codificacion.
 */
export const COOKIE_NAMES = {
  /** Access token (JWT). El servidor de SmartProp lo reenvia en `Authorization: Bearer`. */
  access: "sp_access",
  /** Refresh token opaco. Solo viaja a `/auth/refresh` y `/auth/logout`. */
  refresh: "sp_refresh",
  /** Desafio de 2FA del superadmin. Solo viaja a `/auth/login/2fa`. */
  challenge: "sp_2fa",
  /**
   * D28 · `state.nonce.verifier` del inicio de sesion con Google (anti-CSRF, nonce del `id_token` y PKCE). Vida corta; solo
   * viaja entre el navegador y la API (inicio y callback), nunca pasa por el servidor del panel.
   */
  google: "sp_google",
} as const;

export const COOKIE_PATHS = {
  access: "/",
  refresh: "/api/v1/auth",
  challenge: "/api/v1/auth/login/2fa",
  google: "/api/v1/auth/google",
} as const;

type CookieKind = keyof typeof COOKIE_NAMES;

const VALUE = /^[A-Za-z0-9._-]+$/;

function serialize(kind: CookieKind, value: string, maxAgeSeconds: number): string {
  if (maxAgeSeconds > 0 && !VALUE.test(value)) throw new Error("valor de cookie no permitido");
  const parts = [
    `${COOKIE_NAMES[kind]}=${value}`,
    `Max-Age=${maxAgeSeconds}`,
    `Path=${COOKIE_PATHS[kind]}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ];
  if (maxAgeSeconds <= 0) parts.splice(2, 0, "Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  return parts.join("; ");
}

export function setCookie(
  res: Response,
  kind: CookieKind,
  value: string,
  maxAgeSeconds: number,
): void {
  res.append("Set-Cookie", serialize(kind, value, maxAgeSeconds));
}

export function clearCookie(res: Response, kind: CookieKind): void {
  res.append("Set-Cookie", serialize(kind, "", 0));
}

/** Lee UNA cookie del header `Cookie`. Si el nombre aparece repetido se toma la primera (la mas especifica). */
export function readCookie(req: Request, kind: CookieKind): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== "string" || header.length === 0 || header.length > 4096) return undefined;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== COOKIE_NAMES[kind]) continue;
    const value = part.slice(index + 1).trim();
    return VALUE.test(value) ? value : undefined;
  }
  return undefined;
}
