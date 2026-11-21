import type { Clock } from "../../shared/clock/index.js";
import { endpointsFromBase, GoogleOidcProvider } from "./google-oidc-provider.js";
import type { GoogleOAuthProvider } from "./google-oauth.js";

export { FAKE_GOOGLE_AUTHORIZATION_URL, FakeGoogleOAuthProvider } from "./fake-google-oauth.js";
export type {
  GoogleAuthorizationRequest,
  GoogleCodeExchange,
  GoogleIdentity,
  GoogleOAuthProvider,
} from "./google-oauth.js";
export {
  endpointsFromBase,
  GOOGLE_ENDPOINTS,
  GoogleOidcProvider,
  type GoogleOidcEndpoints,
  type GoogleOidcOptions,
} from "./google-oidc-provider.js";
export {
  JwksCache,
  verifyIdToken,
  type IdTokenExpectations,
  type IdTokenRejection,
  type IdTokenResult,
  type KeyLookup,
} from "./id-token.js";

export interface GoogleSettings {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Solo demo y E2E (nunca en produccion): proveedor OIDC falso del servidor de fakes. */
  oidcBaseUrl?: string | undefined;
}

/** Proveedor real de Google (o el OIDC falso si `oidcBaseUrl`); `undefined` sin configuracion: la funcion queda apagada. */
export function createGoogleOAuthProvider(
  settings: GoogleSettings | undefined,
  clock: Clock,
): GoogleOAuthProvider | undefined {
  if (!settings) return undefined;
  return new GoogleOidcProvider({
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    redirectUri: settings.redirectUri,
    clock,
    ...(settings.oidcBaseUrl ? { endpoints: endpointsFromBase(settings.oidcBaseUrl) } : {}),
  });
}
