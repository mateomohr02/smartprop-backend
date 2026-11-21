import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Clock } from "../clock/index.js";
import { isUuid } from "../tenancy/with-context.js";

/**
 * Ticket de traspaso del inicio de sesion con Google (D28). El navegador vuelve de Google a la API (dominio de la API),
 * pero las cookies de sesion del panel las fija el servidor de SmartProp en SU dominio: la API no puede dejarlas ahi
 * directamente. Entonces el callback valida a Google, vincula la cuenta y entrega al panel este ticket (`?ticket=`);
 * el servidor del panel lo canjea de servidor a servidor en `POST /auth/google/exchange` y recien ahi se abre la sesion.
 *
 * Es un valor firmado `<userId>.<tenantId>.<exp>.<nonce>.<bh>.<firma>` (`bh` = SHA-256 del `binding` que el panel dejo en una cookie de SU navegador: el ticket solo se canjea desde el navegador que inicio el flujo, anti login CSRF): NO es una sesion y no abre ninguna ruta. Dura segundos
 * y es de UN SOLO USO (el modulo `auth` consume el `nonce`). No lleva email ni nada del perfil de Google. La clave se
 * deriva del secreto del JWT con una etiqueta de dominio propia: no se confunde con un access token ni con el desafio de
 * 2FA (formatos y claves distintos).
 */
const DOMAIN = "smartprop:google-handoff:v1";
const SIGNATURE_REGEX = /^[A-Za-z0-9_-]{43}$/;
const NONCE_REGEX = /^[A-Za-z0-9_-]{22}$/;

export interface VerifiedTicket {
  userId: string;
  tenantId: string;
  /** Identificador de un solo uso (22 caracteres base64url). */
  nonce: string;
  /** Vencimiento (epoch en segundos). */
  expiresAt: number;
  /** SHA-256 (base64url, 43 caracteres) del `binding` del navegador que inicio el flujo. */
  bh: string;
}

export interface TicketService {
  readonly ttlSeconds: number;
  issue(input: { userId: string; tenantId: string; bh: string }): string;
  /** Contenido del ticket vigente y bien firmado, o `null` ante cualquier problema (sin distinguir). */
  verify(value: string): VerifiedTicket | null;
}

export interface TicketServiceOptions {
  /** `secrets[0]` firma; todos verifican (misma lista que el JWT, para rotar juntos). */
  secrets: readonly string[];
  ttlSeconds: number;
  clock: Clock;
}

export function createTicketService(options: TicketServiceOptions): TicketService {
  const { secrets, ttlSeconds, clock } = options;
  if (secrets.length === 0 || secrets.some((secret) => secret.length < 32)) {
    throw new Error("El secreto del ticket debe tener al menos 32 caracteres");
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
    throw new Error("La vida del ticket debe ser un entero positivo de segundos");
  }
  const sign = (secret: string, data: string): Buffer =>
    createHmac("sha256", createHmac("sha256", secret).update(DOMAIN).digest())
      .update(data)
      .digest();

  return {
    ttlSeconds,

    issue({ userId, tenantId, bh }) {
      if (!isUuid(userId) || !isUuid(tenantId) || !SIGNATURE_REGEX.test(bh)) {
        throw new Error("Ticket con datos invalidos");
      }
      const exp = Math.floor(clock.now().getTime() / 1000) + ttlSeconds;
      const body = `${userId.toLowerCase()}.${tenantId.toLowerCase()}.${exp}.${randomBytes(16).toString("base64url")}.${bh}`;
      return `${body}.${sign(secrets[0] as string, body).toString("base64url")}`;
    },

    verify(value) {
      if (typeof value !== "string" || value.length > 400) return null;
      const parts = value.split(".");
      if (parts.length !== 6) return null;
      const [userId, tenantId, expText, nonce, bh, signature] = parts as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      if (
        !isUuid(userId) ||
        !isUuid(tenantId) ||
        !/^\d{1,12}$/.test(expText) ||
        !NONCE_REGEX.test(nonce) ||
        !SIGNATURE_REGEX.test(bh) ||
        !SIGNATURE_REGEX.test(signature)
      ) {
        return null;
      }
      const given = Buffer.from(signature, "base64url");
      if (given.toString("base64url") !== signature) return null;
      let valid = false;
      for (const secret of secrets) {
        const expected = sign(secret, `${userId}.${tenantId}.${expText}.${nonce}.${bh}`);
        if (given.length === expected.length && timingSafeEqual(given, expected)) valid = true;
      }
      if (!valid) return null;
      const expiresAt = Number(expText);
      if (expiresAt <= Math.floor(clock.now().getTime() / 1000)) return null;
      return { userId, tenantId, nonce, expiresAt, bh };
    },
  };
}
