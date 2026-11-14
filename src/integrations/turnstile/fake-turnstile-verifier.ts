import type { TurnstileOutcome, TurnstileVerifier } from "./turnstile-verifier.js";

/** Tokens que entiende el falso: un token valido, uno rechazado y uno que simula Cloudflare caido. */
export const FAKE_TURNSTILE_TOKENS = {
  valid: "fake-turnstile-valid",
  invalid: "fake-turnstile-invalid",
  unavailable: "fake-turnstile-unavailable",
} as const;

/**
 * Token que el widget de Turnstile entrega con las claves de sitio de PRUEBA de Cloudflare (siempre pasa, documentado
 * en developers.cloudflare.com/turnstile/troubleshooting/testing): el E2E del sitio usa esas claves, y su token tiene que
 * ser valido para el falso. No es un secreto.
 */
export const CLOUDFLARE_TEST_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";

/**
 * Implementacion falsa en memoria (pruebas unitarias, de integracion, de aislamiento y arnes E2E). Solo el token
 * `FAKE_TURNSTILE_TOKENS.valid` y el de las claves de prueba de Cloudflare pasan; `unavailable` simula Cloudflare caido;
 * todo lo demas es `invalid`. Registra
 * los tokens recibidos (sin ningun dato del visitante) para verificar que se llamo, o que NO se llamo.
 */
export class FakeTurnstileVerifier implements TurnstileVerifier {
  readonly calls: string[] = [];
  /** Si no es `null`, TODAS las verificaciones devuelven este resultado (p. ej. Cloudflare caido). */
  forced: TurnstileOutcome | null = null;

  verify(token: string): Promise<TurnstileOutcome> {
    this.calls.push(token);
    if (this.forced) return Promise.resolve(this.forced);
    if (token === FAKE_TURNSTILE_TOKENS.valid || token === CLOUDFLARE_TEST_TOKEN) {
      return Promise.resolve("valid");
    }
    if (token === FAKE_TURNSTILE_TOKENS.unavailable) return Promise.resolve("unavailable");
    return Promise.resolve("invalid");
  }

  reset(): void {
    this.calls.length = 0;
    this.forced = null;
  }
}
