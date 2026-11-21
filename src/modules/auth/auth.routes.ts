import {
  AcceptInvitationSchema,
  ForgotPasswordSchema,
  GoogleExchangeSchema,
  LoginSchema,
  PasswordResetSchema,
  TotpVerifySchema,
} from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import type { Logger } from "pino";
import type { Lookups } from "../../db/lookups/index.js";
import type { GoogleOAuthProvider } from "../../integrations/google-oauth/index.js";
import type { Clock } from "../../shared/clock/index.js";
import type { Cipher } from "../../shared/crypto/index.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import type { ChallengeService, JwtService, TicketService } from "../../shared/jwt/index.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import { resolveAuthConfig, SCOPES, type AuthConfig } from "./auth.config.js";
import {
  createAuthController,
  requireTrustedOrigin,
  setSessionCookies,
} from "./auth.controller.js";
import { createGoogleController } from "./google.controller.js";
import { createGoogleLoginService } from "./google.service.js";
import { createAuthService, type AuthService } from "./auth.service.js";
import { createAuthObservability, type AuthObservability } from "./observability.js";
import { createCredentialsService, type CredentialsService } from "./credentials.service.js";

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

export interface AuthModuleDeps {
  sequelize: Sequelize;
  jwt: JwtService;
  challenge: ChallengeService;
  cipher: Cipher;
  clock: Clock;
  limiter: RateLimiter;
  /** Sal del rate limiter (marca de codigos TOTP usados). */
  rateLimitSalt: string;
  config?: Partial<AuthConfig>;
  logger?: Pick<Logger, "error"> & Partial<Pick<Logger, "info">>;
  /** Conteos tecnicos sin datos personales; si falta se crea uno (visible en `AuthModule.observability`). */
  observability?: AuthObservability;
  /**
   * D28 · inicio de sesion con Google. Sin esto la funcion esta apagada: el inicio y el callback responden 404 y
   * `GET /auth/providers` dice `{ google: false }`.
   */
  google?: {
    provider: GoogleOAuthProvider;
    ticket: TicketService;
    /** Origen del panel (`APP_BASE_URL`): unico destino de las redirecciones del callback. */
    appBaseUrl: string;
  };
  /** Solo pruebas. */
  lookups?: Lookups;
}

export interface AuthModule {
  auth: AuthService;
  credentials: CredentialsService;
  config: AuthConfig;
  observability: AuthObservability;
}

/**
 * Rutas previas a la sesion (superficie `auth`): sin `authenticate`, con rate limit obligatorio. Antes
 * de conocer el tenant solo se usan las cuatro funciones de busqueda puntual de D20 ampliada (via
 * `auth.service` y `credentials.service`); apenas se conoce, todo sigue bajo `SET LOCAL app.tenant_id` y RLS.
 */
export function registerAuthRoutes(registry: RouteRegistry, deps: AuthModuleDeps): AuthModule {
  // La vida del desafio la fija el servicio que lo firma (configurable por entorno): la configuracion del
  // modulo la toma de ahi, asi cookie, firma y config nunca discrepan.
  const config = resolveAuthConfig({
    ...deps.config,
    challengeTtlSeconds: deps.challenge.ttlSeconds,
  });
  const observability =
    deps.observability ??
    createAuthObservability(
      deps.logger?.info ? { info: (f, m) => deps.logger?.info?.(f, m) } : undefined,
    );
  const auth = createAuthService({ ...deps, config, observability });
  const credentials = createCredentialsService({
    sequelize: deps.sequelize,
    clock: deps.clock,
    config,
    logger: deps.logger,
    lookups: deps.lookups,
  });
  const controller = createAuthController(auth, credentials);
  const googleService = deps.google
    ? createGoogleLoginService({
        sequelize: deps.sequelize,
        clock: deps.clock,
        rateLimitSalt: deps.rateLimitSalt,
        provider: deps.google.provider,
        ticket: deps.google.ticket,
        auth,
        appBaseUrl: deps.google.appBaseUrl,
        lookups: deps.lookups,
      })
    : undefined;
  const googleController = createGoogleController({
    google: googleService,
    logger: deps.logger,
    setSessionCookies,
  });
  const trustedOrigin = requireTrustedOrigin(config.allowedOrigins);
  const ipLimit = (scope: string, limit: number, windowMs = FIFTEEN_MINUTES_MS) => ({
    scope,
    limit,
    windowMs,
  });

  registry
    // SEC-07: el limite por email y por IP corre ANTES de la busqueda del usuario.
    .defineRoute({
      method: "post",
      path: "/api/v1/auth/login",
      surface: "auth",
      body: LoginSchema,
      rateLimit: [
        ipLimit(SCOPES.loginIp, config.loginIpMaxAttempts, config.loginWindowMs),
        {
          scope: SCOPES.loginEmail,
          limit: config.loginMaxAttempts,
          windowMs: config.loginWindowMs,
          by: "body-email",
        },
      ],
      handler: controller.login,
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/auth/login/2fa",
      surface: "auth",
      body: TotpVerifySchema,
      rateLimit: ipLimit(SCOPES.twoFactorIp, 60),
      middlewares: [trustedOrigin],
      handler: controller.verifyTwoFactor,
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/auth/refresh",
      surface: "auth",
      rateLimit: ipLimit(SCOPES.refreshIp, 300),
      middlewares: [trustedOrigin],
      handler: controller.refresh,
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/auth/logout",
      surface: "auth",
      rateLimit: ipLimit(SCOPES.logoutIp, 300),
      middlewares: [trustedOrigin],
      handler: controller.logout,
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/auth/invitations/accept",
      surface: "auth",
      body: AcceptInvitationSchema,
      rateLimit: ipLimit(SCOPES.invitationIp, 30),
      handler: controller.acceptInvitation,
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/auth/password/forgot",
      surface: "auth",
      body: ForgotPasswordSchema,
      // Por IP y, sobre todo, por email: acota el correo que puede recibir una cuenta ajena.
      rateLimit: [
        ipLimit(SCOPES.forgotIp, 30),
        { scope: SCOPES.forgotEmail, limit: 5, windowMs: ONE_HOUR_MS, by: "body-email" },
      ],
      handler: controller.forgotPassword,
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/auth/password/reset",
      surface: "auth",
      body: PasswordResetSchema,
      rateLimit: ipLimit(SCOPES.resetIp, 30),
      handler: controller.resetPassword,
    })
    // D28 · inicio de sesion con Google. `providers` solo dice si el boton corresponde (un booleano, sin secretos).
    .defineRoute({
      method: "get",
      path: "/api/v1/auth/providers",
      surface: "auth",
      rateLimit: ipLimit(SCOPES.providersIp, 600),
      handler: googleController.providers,
    })
    // Las dos rutas que visita el navegador: respuestas siempre en forma de redireccion (ver el controlador).
    .defineRoute({
      method: "get",
      path: "/api/v1/auth/google/start",
      surface: "auth",
      rateLimit: ipLimit(SCOPES.googleStartIp, 60),
      handler: googleController.start,
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/auth/google/callback",
      surface: "auth",
      rateLimit: ipLimit(SCOPES.googleCallbackIp, 60),
      handler: googleController.callback,
    })
    // Solo lo llama el servidor de SmartProp (sin `Origin`): canjea el ticket de un solo uso por la sesion.
    .defineRoute({
      method: "post",
      path: "/api/v1/auth/google/exchange",
      surface: "auth",
      body: GoogleExchangeSchema,
      rateLimit: ipLimit(SCOPES.googleExchangeIp, 60),
      middlewares: [trustedOrigin],
      handler: googleController.exchange,
    });

  return { auth, credentials, config, observability };
}
