import { createHash } from "node:crypto";
import type {
  GoogleAuthorizationRequest,
  GoogleCodeExchange,
  GoogleIdentity,
  GoogleOAuthProvider,
} from "./google-oauth.js";

/** URL base falsa: nadie la visita; sirve para ver los parametros que arma la API. */
export const FAKE_GOOGLE_AUTHORIZATION_URL = "https://google.fake.test/authorize";

interface PendingCode {
  identity: GoogleIdentity;
  /** Si se indica, `exchangeCode` exige este `nonce` (simula un `id_token` con otro nonce). */
  nonce?: string | undefined;
}

/**
 * Proveedor falso en memoria para las pruebas de integracion: no hay red ni firma. La prueba registra un `code` con la
 * identidad que devolveria Google (`registerCode`) y la API lo canjea como siempre. Verifica el PKCE como lo haria
 * Google (el `code_verifier` debe corresponder al `code_challenge` de la autorizacion) y que cada codigo se use una vez.
 */
export class FakeGoogleOAuthProvider implements GoogleOAuthProvider {
  private readonly codes = new Map<string, PendingCode>();
  private readonly challenges = new Set<string>();
  /** Ultima autorizacion que armo la API (la prueba la usa para armar el callback). */
  lastRequest: GoogleAuthorizationRequest | null = null;
  /** Cantidad de canjes intentados (para verificar que un callback invalido no llega a Google). */
  exchangeCalls = 0;

  authorizationUrl(request: GoogleAuthorizationRequest): string {
    this.lastRequest = request;
    this.challenges.add(request.codeChallenge);
    const url = new URL(FAKE_GOOGLE_AUTHORIZATION_URL);
    url.searchParams.set("state", request.state);
    url.searchParams.set("nonce", request.nonce);
    url.searchParams.set("code_challenge", request.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  }

  registerCode(code: string, identity: GoogleIdentity, options: { nonce?: string } = {}): void {
    this.codes.set(code, { identity, nonce: options.nonce });
  }

  exchangeCode(input: GoogleCodeExchange): Promise<GoogleIdentity | null> {
    this.exchangeCalls += 1;
    const pending = this.codes.get(input.code);
    // Un codigo se usa una sola vez, haya salido bien o mal.
    this.codes.delete(input.code);
    if (!pending) return Promise.resolve(null);
    const challenge = createHash("sha256").update(input.codeVerifier).digest("base64url");
    if (!this.challenges.has(challenge)) return Promise.resolve(null);
    if (pending.nonce !== undefined && pending.nonce !== input.nonce) return Promise.resolve(null);
    return Promise.resolve(pending.identity);
  }
}
