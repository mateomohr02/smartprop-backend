import {
  createPublicKey,
  verify as verifySignature,
  type JsonWebKey,
  type KeyObject,
} from "node:crypto";
import type { Clock } from "../../shared/clock/index.js";
import type { GoogleIdentity } from "./google-oauth.js";

/**
 * Validacion del `id_token` de Google (OpenID Connect Core 3.1.3.7), sin dependencias: RS256 con `node:crypto`.
 * Comprueba la firma contra las claves JWKS publicadas, `iss`, `aud` (= client id), `exp`, `nonce` y `email_verified`.
 *
 * Los motivos de rechazo (`IdTokenRejection`) son etiquetas tecnicas para las pruebas: ni el token ni sus claims salen
 * de aca hacia logs o errores.
 */
export type IdTokenRejection =
  | "malformed"
  | "algorithm"
  | "unknown_key"
  | "signature"
  | "issuer"
  | "audience"
  | "expired"
  | "not_yet_valid"
  | "nonce"
  | "subject"
  | "email"
  | "email_unverified";

export type IdTokenResult =
  { ok: true; identity: GoogleIdentity } | { ok: false; reason: IdTokenRejection };

export interface IdTokenExpectations {
  /** `iss` aceptados (Google publica dos formas: con y sin esquema). */
  issuers: readonly string[];
  clientId: string;
  nonce: string;
  now: Date;
  /** Tolerancia de reloj (segundos) para `exp` e `iat`. */
  clockSkewSeconds?: number;
  /** Solo el proveedor OIDC falso: acepta `email_verified: "true"` (texto). Con Google real solo vale el booleano `true`. */
  acceptTextEmailVerified?: boolean;
}

/** Claves publicas indexadas por `kid`. */
export type KeyLookup = (kid: string) => Promise<KeyObject | null>;

const MAX_TOKEN_LENGTH = 8192;
const SEGMENT = /^[A-Za-z0-9_-]+$/;

function decodeJson(segment: string): Record<string, unknown> | null {
  if (!SEGMENT.test(segment)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isVerified(value: unknown, allowText: boolean): boolean {
  // Google manda un booleano en el `id_token`. El texto "true" solo se acepta con el proveedor falso (demo y E2E).
  return value === true || (allowText && value === "true");
}

export async function verifyIdToken(
  token: string,
  lookupKey: KeyLookup,
  expected: IdTokenExpectations,
): Promise<IdTokenResult> {
  const fail = (reason: IdTokenRejection): IdTokenResult => ({ ok: false, reason });
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return fail("malformed");
  }
  const parts = token.split(".");
  if (parts.length !== 3) return fail("malformed");
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  const header = decodeJson(headerPart);
  const claims = decodeJson(payloadPart);
  if (!header || !claims || !SEGMENT.test(signaturePart)) return fail("malformed");

  // Solo RS256: nunca `none` ni HS256 (confusion de algoritmo).
  if (header.alg !== "RS256") return fail("algorithm");
  const kid = header.kid;
  if (typeof kid !== "string" || kid.length === 0 || kid.length > 200) return fail("unknown_key");
  const key = await lookupKey(kid);
  if (!key) return fail("unknown_key");

  const signed = Buffer.from(`${headerPart}.${payloadPart}`, "utf8");
  let validSignature = false;
  try {
    validSignature = verifySignature(
      "RSA-SHA256",
      signed,
      key,
      Buffer.from(signaturePart, "base64url"),
    );
  } catch {
    validSignature = false;
  }
  if (!validSignature) return fail("signature");

  const skew = expected.clockSkewSeconds ?? 60;
  const nowSeconds = Math.floor(expected.now.getTime() / 1000);

  if (typeof claims.iss !== "string" || !expected.issuers.includes(claims.iss)) {
    return fail("issuer");
  }
  const audience = claims.aud;
  const audiences = Array.isArray(audience) ? audience : [audience];
  if (!audiences.includes(expected.clientId)) return fail("audience");
  // Con varias audiencias, `azp` debe ser nuestro client id (OIDC Core 3.1.3.7 punto 4-5).
  if (Array.isArray(audience) && audience.length > 1 && claims.azp !== expected.clientId) {
    return fail("audience");
  }
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) return fail("malformed");
  if (claims.exp + skew <= nowSeconds) return fail("expired");
  if (claims.iat !== undefined) {
    if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) return fail("malformed");
    if (claims.iat - skew > nowSeconds) return fail("not_yet_valid");
  }
  if (typeof claims.nonce !== "string" || claims.nonce !== expected.nonce) return fail("nonce");
  if (typeof claims.sub !== "string" || claims.sub.length === 0 || claims.sub.length > 255) {
    return fail("subject");
  }
  if (typeof claims.email !== "string" || claims.email.length === 0 || claims.email.length > 320) {
    return fail("email");
  }
  if (!isVerified(claims.email_verified, expected.acceptTextEmailVerified === true))
    return fail("email_unverified");

  return {
    ok: true,
    identity: { sub: claims.sub, email: claims.email, emailVerified: true },
  };
}

// --- JWKS con cache -------------------------------------------------------------------------------

export interface JwksCacheOptions {
  url: string;
  clock: Clock;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Vida por defecto del cache si la respuesta no trae `Cache-Control: max-age`. */
  defaultTtlMs?: number;
  /** Minimo entre dos descargas por una `kid` desconocida (evita que tokens falsos nos hagan descargar sin parar). */
  refetchCooldownMs?: number;
}

const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Cache de las claves publicas de Google. Se renueva al vencer (segun `Cache-Control`) y, con una `kid` desconocida,
 * una vez cada `refetchCooldownMs` (rotacion de claves). Una descarga fallida no borra las claves que ya tenia.
 */
export class JwksCache {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly defaultTtlMs: number;
  private readonly cooldownMs: number;
  private keys = new Map<string, KeyObject>();
  private expiresAt = 0;
  private lastFetchAt = Number.NEGATIVE_INFINITY;
  private inflight: Promise<void> | null = null;

  constructor(private readonly options: JwksCacheOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 3_000;
    this.defaultTtlMs = options.defaultTtlMs ?? 60 * 60 * 1000;
    this.cooldownMs = options.refetchCooldownMs ?? 60_000;
  }

  readonly lookup: KeyLookup = async (kid) => {
    const now = this.options.clock.now().getTime();
    const cached = this.keys.get(kid);
    if (cached && now < this.expiresAt) return cached;
    // Descarga si vencio el cache o la `kid` es desconocida, pero nunca mas de una vez por `cooldown`: ni siquiera
    // cuando Google no responde (cada intento fallido tambien cuenta).
    if (now - this.lastFetchAt >= this.cooldownMs) await this.refresh();
    return this.keys.get(kid) ?? null;
  };

  private refresh(): Promise<void> {
    this.inflight ??= this.download().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async download(): Promise<void> {
    this.lastFetchAt = this.options.clock.now().getTime();
    try {
      const response = await this.fetchImpl(this.options.url, {
        method: "GET",
        redirect: "error",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      const body: unknown = await response.json();
      const list = (body as { keys?: unknown }).keys;
      if (!Array.isArray(list)) return;
      const next = new Map<string, KeyObject>();
      for (const jwk of list as unknown[]) {
        if (typeof jwk !== "object" || jwk === null) continue;
        const { kid, kty, use } = jwk as { kid?: unknown; kty?: unknown; use?: unknown };
        if (typeof kid !== "string" || kty !== "RSA" || (use !== undefined && use !== "sig"))
          continue;
        try {
          next.set(kid, createPublicKey({ key: jwk as JsonWebKey, format: "jwk" }));
        } catch {
          // Clave que no se puede leer: se ignora.
        }
      }
      if (next.size === 0) return;
      this.keys = next;
      const maxAge = /max-age=(\d+)/i.exec(response.headers.get("cache-control") ?? "")?.[1];
      const ttl = maxAge ? Number(maxAge) * 1000 : this.defaultTtlMs;
      this.expiresAt =
        this.options.clock.now().getTime() + Math.min(Math.max(ttl, MIN_TTL_MS), MAX_TTL_MS);
    } catch {
      // Red caida o respuesta rara: se conserva lo que haya.
    }
  }
}
