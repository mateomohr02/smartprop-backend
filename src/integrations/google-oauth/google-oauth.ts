/**
 * Inicio de sesion con Google (D28) detras de una interfaz: la API nunca habla con Google desde otro lugar. Hay una
 * implementacion real (`GoogleOidcProvider`, OpenID Connect con authorization code + PKCE) y una falsa en memoria
 * (`FakeGoogleOAuthProvider`). Los tests y la demo NUNCA llaman a Google: usan la falsa o el proveedor OIDC falso del
 * servidor de fakes (la implementacion real apuntada a el).
 *
 * Privacidad (D28.7): de Google solo importa el `sub` (se guarda) y el email verificado (se usa para buscar la cuenta
 * y se descarta). Ni el `id_token` ni el email salen de estos metodos hacia logs, errores o la auditoria.
 */
export interface GoogleIdentity {
  /** Identificador estable de la cuenta de Google. */
  sub: string;
  /** Email de la cuenta de Google (solo para buscar al usuario; nunca se guarda ni se loguea). */
  email: string;
  /** `email_verified` del `id_token`. */
  emailVerified: boolean;
}

export interface GoogleAuthorizationRequest {
  /** Anti-CSRF del flujo (cookie httpOnly + parametro). */
  state: string;
  /** Va dentro del `id_token`; se compara con el de la cookie. */
  nonce: string;
  /** PKCE: `base64url(sha256(code_verifier))`. */
  codeChallenge: string;
}

export interface GoogleCodeExchange {
  code: string;
  /** PKCE: el secreto original del `code_challenge`. */
  codeVerifier: string;
  /** El `nonce` que se envio al iniciar; el `id_token` debe traerlo igual. */
  nonce: string;
}

export interface GoogleOAuthProvider {
  /** URL de Google a la que se redirige al navegador (`response_type=code`, `scope=openid email`, PKCE S256). */
  authorizationUrl(request: GoogleAuthorizationRequest): string;
  /**
   * Canjea el codigo y valida el `id_token` (firma con las claves JWKS, `iss`, `aud`, `exp`, `nonce`). No lanza:
   * cualquier falla (red, codigo invalido, token invalido) es `null`, sin detalle hacia afuera.
   */
  exchangeCode(input: GoogleCodeExchange): Promise<GoogleIdentity | null>;
}
