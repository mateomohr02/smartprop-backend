import { CloudflareTurnstileVerifier } from "./cloudflare-turnstile.js";
import { FakeTurnstileVerifier } from "./fake-turnstile-verifier.js";
import type { TurnstileVerifier } from "./turnstile-verifier.js";

export {
  CloudflareTurnstileVerifier,
  TURNSTILE_VERIFY_URL,
  type CloudflareTurnstileOptions,
} from "./cloudflare-turnstile.js";
export {
  CLOUDFLARE_TEST_TOKEN,
  FAKE_TURNSTILE_TOKENS,
  FakeTurnstileVerifier,
} from "./fake-turnstile-verifier.js";
export type { TurnstileOutcome, TurnstileVerifier } from "./turnstile-verifier.js";

/**
 * Real con la clave secreta; falso en memoria sin ella (solo el arnes de pruebas y el desarrollo local:
 * `requireSecurityEnv` lo restringe, igual que el almacen de medios).
 */
export function createTurnstileVerifier(secret: string | undefined): TurnstileVerifier {
  return secret ? new CloudflareTurnstileVerifier({ secret }) : new FakeTurnstileVerifier();
}
