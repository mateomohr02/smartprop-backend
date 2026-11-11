import { createHmac, timingSafeEqual } from "node:crypto";
import type { Clock } from "../clock/index.js";
import { isUuid } from "../tenancy/with-context.js";

/**
 * Desafio de 2FA del superadmin (L12): lo que queda entre "contrasena correcta" y "codigo TOTP
 * correcto". Es un valor firmado y sin estado (`<userId>.<exp>.<firma>`) que viaja en una cookie
 * httpOnly de vida corta; NO es una sesion: no abre ninguna ruta, solo habilita `POST /auth/login/2fa`.
 *
 * La clave de firma se deriva del secreto del JWT con una etiqueta de dominio, asi un desafio no puede
 * confundirse con un access token ni al reves (formatos y claves distintos).
 */
const DOMAIN = "smartprop:2fa-challenge:v1";
const SIGNATURE_REGEX = /^[A-Za-z0-9_-]{43}$/;

export interface ChallengeService {
  issue(userId: string): { value: string; maxAgeSeconds: number };
  /** Id del usuario del desafio vigente, o `null` ante cualquier problema (sin distinguir). */
  verify(value: string): string | null;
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
  const sign = (secret: string, data: string): Buffer =>
    createHmac("sha256", createHmac("sha256", secret).update(DOMAIN).digest())
      .update(data)
      .digest();

  return {
    issue(userId) {
      if (!isUuid(userId)) throw new Error("Desafio con usuario invalido");
      const exp = Math.floor(clock.now().getTime() / 1000) + ttlSeconds;
      const body = `${userId.toLowerCase()}.${exp}`;
      return {
        value: `${body}.${sign(secrets[0] as string, body).toString("base64url")}`,
        maxAgeSeconds: ttlSeconds,
      };
    },

    verify(value) {
      if (typeof value !== "string" || value.length > 200) return null;
      const parts = value.split(".");
      if (parts.length !== 3) return null;
      const [userId, expText, signature] = parts as [string, string, string];
      if (!isUuid(userId) || !/^\d{1,12}$/.test(expText) || !SIGNATURE_REGEX.test(signature)) {
        return null;
      }
      const given = Buffer.from(signature, "base64url");
      if (given.toString("base64url") !== signature) return null;
      let valid = false;
      for (const secret of secrets) {
        const expected = sign(secret, `${userId}.${expText}`);
        if (given.length === expected.length && timingSafeEqual(given, expected)) valid = true;
      }
      if (!valid) return null;
      if (Number(expText) <= Math.floor(clock.now().getTime() / 1000)) return null;
      return userId;
    },
  };
}
