import type { TurnstileOutcome, TurnstileVerifier } from "./turnstile-verifier.js";

/** Endpoint de verificacion de Cloudflare (https://developers.cloudflare.com/turnstile/get-started/server-side-validation/). */
export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export interface CloudflareTurnstileOptions {
  /** Clave secreta del widget (`TURNSTILE_SECRET_KEY`). Nunca se registra ni viaja en un error. */
  secret: string;
  /** Tope del pedido (ms). El formulario espera esta verificacion dentro del request del visitante. */
  timeoutMs?: number;
  /** Solo pruebas: reemplaza `fetch`. */
  fetchImpl?: typeof fetch;
  /** Solo pruebas: la URL es siempre la de Cloudflare. */
  verifyUrl?: string;
}

/**
 * Codigos de error de Cloudflare que significan "el TOKEN no sirve" (el visitante o un bot lo manda mal): son
 * `invalid`. Cualquier otro motivo (secreto invalido, `internal-error`, `bad-request`, codigos nuevos) es un
 * problema de configuracion o de Cloudflare: `unavailable`.
 */
const TOKEN_ERROR_CODES: ReadonlySet<string> = new Set([
  "missing-input-response",
  "invalid-input-response",
  "timeout-or-duplicate",
]);

/**
 * Implementacion real. Un solo intento por llamada (sin reintentos: el visitante espera) y sin seguir
 * redirecciones. NO manda la IP del visitante (`remoteip` es opcional): la IP solo vive en memoria para el rate
 * limit. Responde `unavailable` ante timeout, red, HTTP distinto de 2xx, cuerpo que no es JSON o forma inesperada.
 */
export class CloudflareTurnstileVerifier implements TurnstileVerifier {
  private readonly secret: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly verifyUrl: string;

  constructor(options: CloudflareTurnstileOptions) {
    if (options.secret.length === 0) throw new Error("Turnstile: falta la clave secreta");
    this.secret = options.secret;
    this.timeoutMs = options.timeoutMs ?? 3_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.verifyUrl = options.verifyUrl ?? TURNSTILE_VERIFY_URL;
  }

  async verify(token: string): Promise<TurnstileOutcome> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.verifyUrl, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({ secret: this.secret, response: token }).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // Timeout, corte de red o redireccion: el motivo puede traer la URL, asi que no se propaga.
      return "unavailable";
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return "unavailable";
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return "unavailable";
    }
    if (typeof body !== "object" || body === null) return "unavailable";
    const { success, "error-codes": codes } = body as {
      success?: unknown;
      "error-codes"?: unknown;
    };
    if (success === true) return "valid";
    if (success !== false) return "unavailable";
    const list = Array.isArray(codes) ? codes : [];
    // Sin ningun codigo no se sabe por que: no se castiga al visitante.
    if (list.length === 0) return "unavailable";
    // Basta UN codigo de configuracion o de Cloudflare para no poder afirmar que el token es el culpable.
    return list.every((code) => typeof code === "string" && TOKEN_ERROR_CODES.has(code))
      ? "invalid"
      : "unavailable";
  }
}
