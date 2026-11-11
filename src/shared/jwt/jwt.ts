import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { UserRoleSchema, type UserRole } from "@smartprop/shared";
import { z } from "zod";
import type { Clock } from "../clock/index.js";
import { isUuid } from "../tenancy/with-context.js";

/**
 * JWT de sesion de vida corta (D18: <= 15 min), HS256 con secreto de entorno. Se implementa con
 * `node:crypto` para fijar el algoritmo: el verificador acepta SOLO `HS256` (nunca `none` ni el
 * algoritmo que declare el token).
 *
 * El token identifica; no autoriza por si solo: `authenticate` revalida usuario, rol, tenant y
 * sesion contra la DB en cada request. Claims: `sub` (usuario), `tid` (tenant; nulo solo para
 * superadmin), `role`, `sid` (sesion: id de la familia de `RefreshToken`; revocar la sesion invalida el
 * access token), `aud` (superficie: `panel` para usuarios de un tenant, `admin` para el superadmin) y
 * `mfa` (solo superadmin: el 2FA ya se valido al emitir el token).
 *
 * Rotacion del secreto: poner el secreto nuevo en `JWT_ACCESS_SECRET` y el viejo en
 * `JWT_ACCESS_SECRET_PREVIOUS`; se firma con el nuevo y se verifica con ambos. Pasados TTL minutos
 * (maximo 15) se elimina el anterior. Un secreto comprometido se retira de inmediato (los usuarios
 * vuelven a iniciar sesion con su refresh token).
 */
const MAX_TOKEN_LENGTH = 2048;
const CLOCK_SKEW_SECONDS = 30;
const HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
/** Firma HMAC-SHA256 en base64url canonico: 43 caracteres, sin relleno. */
const SIGNATURE_REGEX = /^[A-Za-z0-9_-]{43}$/;

/** Superficie a la que va dirigido el token. */
export type TokenAudience = "panel" | "admin";

export interface SessionClaims {
  /** Id del usuario. */
  sub: string;
  /** Id del tenant; nulo solo si `role` es `superadmin`. */
  tid: string | null;
  role: UserRole;
  /** Id de la sesion (familia de `RefreshToken`). */
  sid: string;
  /** Solo superadmin: el segundo factor ya se valido al emitir el token. */
  mfa?: true;
}

/** Superficie que corresponde a un rol: el superadmin solo entra al backoffice, el resto al panel. */
export function audienceForRole(role: UserRole): TokenAudience {
  return role === "superadmin" ? "admin" : "panel";
}

const UuidSchema = z.string().refine(isUuid, "uuid invalido");

const PayloadSchema = z
  .object({
    sub: UuidSchema,
    tid: UuidSchema.nullable(),
    role: UserRoleSchema,
    sid: UuidSchema,
    aud: z.enum(["panel", "admin"]),
    mfa: z.literal(true).optional(),
    iss: z.string(),
    iat: z.number().int(),
    exp: z.number().int(),
    jti: z.string().optional(),
  })
  .refine(
    (claims) =>
      claims.role === "superadmin"
        ? claims.tid === null && claims.mfa === true && claims.aud === "admin"
        : claims.tid !== null && claims.mfa === undefined && claims.aud === "panel",
    "claims incoherentes con el rol",
  );

export interface JwtServiceOptions {
  /** `secrets[0]` firma; todos verifican (rotacion). Minimo 32 caracteres cada uno. */
  secrets: readonly string[];
  issuer: string;
  ttlSeconds: number;
  clock: Clock;
}

export interface JwtService {
  sign(claims: SessionClaims): string;
  /**
   * Devuelve los claims de un token valido y vigente; `null` ante CUALQUIER problema (sin distinguir).
   * `aud` viaja en el resultado para que el middleware decida segun la superficie que protege.
   */
  verify(token: string): (SessionClaims & { aud: TokenAudience }) | null;
}

function hmac(secret: string, data: string): Buffer {
  return createHmac("sha256", secret).update(data).digest();
}

export function createJwtService(options: JwtServiceOptions): JwtService {
  const { secrets, issuer, ttlSeconds, clock } = options;
  if (secrets.length === 0 || secrets.some((secret) => secret.length < 32)) {
    throw new Error("El secreto del JWT debe tener al menos 32 caracteres");
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 900) {
    throw new RangeError("La vida del access token debe estar entre 1 y 900 segundos");
  }
  const [signingSecret] = secrets as [string, ...string[]];

  return {
    sign(claims) {
      const aud = audienceForRole(claims.role);
      const parsed = PayloadSchema.safeParse({ ...claims, aud, iss: issuer, iat: 0, exp: 0 });
      if (!parsed.success) throw new Error("Claims de sesion invalidos");
      const iat = Math.floor(clock.now().getTime() / 1000);
      const payload = Buffer.from(
        JSON.stringify({
          sub: claims.sub,
          tid: claims.tid,
          role: claims.role,
          sid: claims.sid,
          aud,
          ...(claims.mfa ? { mfa: true } : {}),
          iss: issuer,
          iat,
          exp: iat + ttlSeconds,
          jti: randomBytes(12).toString("base64url"),
        }),
      ).toString("base64url");
      const signingInput = `${HEADER}.${payload}`;
      return `${signingInput}.${hmac(signingSecret, signingInput).toString("base64url")}`;
    },

    verify(token) {
      if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
        return null;
      }
      const parts = token.split(".");
      if (parts.length !== 3) return null;
      const [header, payload, signature] = parts as [string, string, string];
      // Solo el encabezado exacto que emitimos: rechaza `alg: none`, RS256, `kid`, etc.
      if (header !== HEADER) return null;

      // Solo la codificacion canonica de la firma: base64url admite varias cadenas para los mismos
      // bytes (bits sobrantes del ultimo caracter); aceptarlas daria variantes validas del mismo token.
      if (!SIGNATURE_REGEX.test(signature)) return null;
      const given = Buffer.from(signature, "base64url");
      if (given.toString("base64url") !== signature) return null;

      const signingInput = `${header}.${payload}`;
      let valid = false;
      for (const secret of secrets) {
        const expected = hmac(secret, signingInput);
        if (given.length === expected.length && timingSafeEqual(given, expected)) valid = true;
      }
      if (!valid) return null;

      let json: unknown;
      try {
        json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
      } catch {
        return null;
      }
      const parsed = PayloadSchema.safeParse(json);
      if (!parsed.success) return null;
      const claims = parsed.data;

      const now = Math.floor(clock.now().getTime() / 1000);
      if (claims.iss !== issuer) return null;
      if (claims.exp <= now) return null;
      if (claims.iat > now + CLOCK_SKEW_SECONDS) return null;
      // Un token con vida mayor a la configurada no lo emitio esta API.
      if (claims.exp - claims.iat > ttlSeconds) return null;

      return {
        sub: claims.sub,
        tid: claims.tid,
        role: claims.role,
        sid: claims.sid,
        aud: claims.aud,
        ...(claims.mfa ? { mfa: true as const } : {}),
      };
    },
  };
}
