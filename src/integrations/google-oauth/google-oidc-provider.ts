import type { Clock } from "../../shared/clock/index.js";
import type {
  GoogleAuthorizationRequest,
  GoogleCodeExchange,
  GoogleIdentity,
  GoogleOAuthProvider,
} from "./google-oauth.js";
import { JwksCache, verifyIdToken } from "./id-token.js";

/** Endpoints de Google (https://accounts.google.com/.well-known/openid-configuration). */
export const GOOGLE_ENDPOINTS = {
  authorization: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  jwks: "https://www.googleapis.com/oauth2/v3/certs",
  /** Google publica el `iss` con y sin esquema. */
  issuers: ["https://accounts.google.com", "accounts.google.com"],
} as const;

export interface GoogleOidcEndpoints {
  authorization: string;
  token: string;
  jwks: string;
  issuers: readonly string[];
}

/**
 * Endpoints de un proveedor OIDC con la forma `<base>/authorize`, `<base>/token`, `<base>/jwks` y `iss = <base>`. Solo
 * lo usan la demo y los E2E contra el servidor de fakes (`GOOGLE_OIDC_BASE_URL`); la configuracion de entorno lo
 * rechaza en produccion.
 */
export function endpointsFromBase(baseUrl: string): GoogleOidcEndpoints {
  const base = baseUrl.replace(/\/+$/, "");
  return {
    authorization: `${base}/authorize`,
    token: `${base}/token`,
    jwks: `${base}/jwks`,
    issuers: [base],
  };
}

export interface GoogleOidcOptions {
  clientId: string;
  /** Nunca se registra ni viaja en un error. */
  clientSecret: string;
  redirectUri: string;
  clock: Clock;
  endpoints?: GoogleOidcEndpoints;
  timeoutMs?: number;
  /** Solo pruebas. */
  fetchImpl?: typeof fetch;
}

/**
 * Implementacion real (OIDC, authorization code + PKCE). Un solo intento por llamada y sin seguir redirecciones. Nada
 * del `id_token` ni del perfil sale de aca: ante cualquier falla devuelve `null`.
 */
export class GoogleOidcProvider implements GoogleOAuthProvider {
  private readonly endpoints: GoogleOidcEndpoints;
  private readonly jwks: JwksCache;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: GoogleOidcOptions) {
    if (!options.clientId || !options.clientSecret || !options.redirectUri) {
      throw new Error("Google: faltan el client id, el secreto o el redirect URI");
    }
    this.endpoints = options.endpoints ?? { ...GOOGLE_ENDPOINTS };
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.jwks = new JwksCache({
      url: this.endpoints.jwks,
      clock: options.clock,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
  }

  authorizationUrl(request: GoogleAuthorizationRequest): string {
    const url = new URL(this.endpoints.authorization);
    url.searchParams.set("client_id", this.options.clientId);
    url.searchParams.set("redirect_uri", this.options.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "openid email");
    url.searchParams.set("state", request.state);
    url.searchParams.set("nonce", request.nonce);
    url.searchParams.set("code_challenge", request.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("prompt", "select_account");
    return url.toString();
  }

  async exchangeCode(input: GoogleCodeExchange): Promise<GoogleIdentity | null> {
    let idToken: string;
    try {
      const response = await this.fetchImpl(this.endpoints.token, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: input.code,
          code_verifier: input.codeVerifier,
          redirect_uri: this.options.redirectUri,
          client_id: this.options.clientId,
          client_secret: this.options.clientSecret,
        }).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const body: unknown = await response.json();
      const token = (body as { id_token?: unknown } | null)?.id_token;
      if (typeof token !== "string") return null;
      idToken = token;
    } catch {
      // Timeout, red o redireccion: el motivo puede traer la URL o el cuerpo, asi que no se propaga.
      return null;
    }

    try {
      const result = await verifyIdToken(idToken, this.jwks.lookup, {
        issuers: this.endpoints.issuers,
        clientId: this.options.clientId,
        nonce: input.nonce,
        now: this.options.clock.now(),
        // El texto "true" solo con endpoints propios (proveedor falso); con Google real, solo el booleano.
        acceptTextEmailVerified: this.options.endpoints !== undefined,
      });
      return result.ok ? result.identity : null;
    } catch {
      return null;
    }
  }
}
