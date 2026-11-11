import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Clock } from "../clock/index.js";
import { isUuid } from "../tenancy/with-context.js";

/**
 * Desafio de 2FA del superadmin (L12): lo que queda entre "contrasena correcta" y "codigo TOTP
 * correcto". Es un valor firmado (`<userId>.<exp>.<nonce>.<firma>`) que viaja en una cookie httpOnly de
 * vida corta; NO es una sesion: no abre ninguna ruta, solo habilita `POST /auth/login/2fa`.
 *
 * El `nonce` aleatorio hace al desafio de UN SOLO USO por intento: el modulo `auth` lo consume (lo marca
 * como usado) en cada `login/2fa`; ante un codigo incorrecto emite otro desafio con otro nonce. Asi un
 * desafio copiado no permite probar codigos en paralelo desde varios lados.
 *
 * La clave de firma se deriva del secreto del JWT con una etiqueta de dominio, asi un desafio no puede
 * confundirse con un access token ni al reves (formatos y claves distintos).
 */
const DOMAIN = "smartprop:2fa-challenge:v2";
const SIGNATURE_REGEX = /^[A-Za-z0-9_-]{43}$/;
const NONCE_REGEX = /^[A-Za-z0-9_-]{22}$/;

export interface VerifiedChallenge {
  userId: string;
  /** Identificador de un solo uso (22 caracteres base64url). */
  nonce: string;
  /** Vencimiento (epoch en segundos). */
  expiresAt: number;
  /** Instante de emision (epoch en segundos): `expiresAt - ttlSeconds`. */
  issuedAt: number;
}

export interface ChallengeService {
  /** Vida del desafio en segundos (la cookie vence a la vez). */
  readonly ttlSeconds: number;
  issue(userId: string): { value: string; maxAgeSeconds: number };
  /** Contenido del desafio vigente y bien firmado, o `null` ante cualquier problema (sin distinguir). */
  verify(value: string): VerifiedChallenge | null;
}

export interface ChallengeServiceOptions {
  /** `secrets[0]` firma; todos verifican (misma lista que el JWT, para rotar juntos). */
  secrets: readonly string[];
  ttlSeconds: number;
  clock: Clock;
}

export function createChallengeService(options: ChallengeServiceOptions): ChallengeService {
  const { secrets, ttlSeconds, clock } = options;
  if (secrets.length === 0 || secrets.some((secret) => secret.length < 32)) {
    throw new Error("El secreto del desafio debe tener al menos 32 caracteres");
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
    throw new Error("La vida del desafio debe ser un entero positivo de segundos");
  }
  const sign = (secret: string, data: string): Buffer =>
    createHmac("sha256", createHmac("sha256", secret).update(DOMAIN).digest())
      .update(data)
      .digest();

  return {
    ttlSeconds,

    issue(userId) {
      if (!isUuid(userId)) throw new Error("Desafio con usuario invalido");
      const exp = Math.floor(clock.now().getTime() / 1000) + ttlSeconds;
      const body = `${userId.toLowerCase()}.${exp}.${randomBytes(16).toString("base64url")}`;
      return {
        value: `${body}.${sign(secrets[0] as string, body).toString("base64url")}`,
        maxAgeSeconds: ttlSeconds,
      };
    },

    verify(value) {
      if (typeof value !== "string" || value.length > 200) return null;
      const parts = value.split(".");
      if (parts.length !== 4) return null;
      const [userId, expText, nonce, signature] = parts as [string, string, string, string];
      if (
        !isUuid(userId) ||
        !/^\d{1,12}$/.test(expText) ||
        !NONCE_REGEX.test(nonce) ||
        !SIGNATURE_REGEX.test(signature)
      ) {
        return null;
      }
      const given = Buffer.from(signature, "base64url");
      if (given.toString("base64url") !== signature) return null;
      let valid = false;
      for (const secret of secrets) {
        const expected = sign(secret, `${userId}.${expText}.${nonce}`);
        if (given.length === expected.length && timingSafeEqual(given, expected)) valid = true;
      }
      if (!valid) return null;
      const expiresAt = Number(expText);
      if (expiresAt <= Math.floor(clock.now().getTime() / 1000)) return null;
      return { userId, nonce, expiresAt, issuedAt: expiresAt - ttlSeconds };
    },
  };
}
