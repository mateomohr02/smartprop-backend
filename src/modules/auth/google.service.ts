import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { EmailSchema } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { createLookups, type Lookups } from "../../db/lookups/index.js";
import { LoginRateLimitModel } from "../../db/models/login-rate-limit.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { UserModel } from "../../db/models/user.model.js";
import type { GoogleOAuthProvider } from "../../integrations/google-oauth/index.js";
import type { Clock } from "../../shared/clock/index.js";
import type { TicketService } from "../../shared/jwt/index.js";
import { hashRateLimitKey } from "../../shared/ratelimit/index.js";
import { linkGoogleSub, readGoogleSub, withTenantContext } from "../../shared/tenancy/index.js";
import { writeAudit } from "./audit.js";
import { SCOPES } from "./auth.config.js";
import {
  invalidCredentials,
  tenantAllowsGoogleLogin,
  type AuthService,
  type IssuedSession,
} from "./auth.service.js";

/** Vida de la cookie `state.nonce.verifier`: lo que tarda una persona en elegir su cuenta de Google. */
export const GOOGLE_COOKIE_MAX_AGE_SECONDS = 600;

/** Ruta del panel que canjea el ticket y fija las cookies de sesion en su dominio (relativa a `APP_BASE_URL`). */
export const PANEL_GOOGLE_HANDOFF_PATH = "/smartprop/sesion/google";
/** Ruta del panel a la que vuelve cualquier fallo; mensaje generico, sin motivo. */
export const PANEL_GOOGLE_FAILURE_PATH = "/smartprop/ingresar?error=google";

const B64URL_43 = /^[A-Za-z0-9_-]{43}$/;
const MAX_CODE_LENGTH = 2048;

export interface GoogleLoginServiceDeps {
  sequelize: Sequelize;
  clock: Clock;
  /** Sal del rate limiter: marca los tickets ya canjeados. */
  rateLimitSalt: string;
  provider: GoogleOAuthProvider;
  ticket: TicketService;
  auth: Pick<AuthService, "openSessionForUser">;
  /** Origen del panel (`APP_BASE_URL`). Las redirecciones salen SIEMPRE de aca, nunca de un dato del request. */
  appBaseUrl: string;
  /** Solo pruebas. */
  lookups?: Lookups;
}

export interface GoogleStart {
  /** URL de Google a la que se redirige al navegador. */
  redirectUrl: string;
  /** Valor de la cookie `sp_google`. */
  cookieValue: string;
}

export interface GoogleLoginService {
  /**
   * Inicia el flujo. `bh` es el SHA-256 (base64url) del `binding` que el panel dejo en una cookie del navegador: va dentro de la
   * cookie `sp_google` y despues dentro del ticket. `null` si falta o esta mal formado (no se inicia nada).
   */
  start(bh: string | undefined): GoogleStart | null;
  /**
   * Procesa el regreso de Google. Devuelve el ticket para el panel, o lanza el 401 generico ante CUALQUIER rechazo
   * (cookie ausente o alterada, `state` distinto, codigo invalido, `id_token` invalido, email no verificado, usuario
   * inexistente, desactivado, superadmin, inmobiliaria bloqueada, `sub` distinto): sin distinguir el motivo.
   */
  handleCallback(input: {
    code: string | undefined;
    state: string | undefined;
    cookie: string | undefined;
  }): Promise<{ ticket: string }>;
  /** Canjea el ticket (un solo uso) por la sesion. 401 generico si no sirve. */
  exchange(ticket: string, binding: string): Promise<IssuedSession>;
  /** URL absoluta (en el origen del panel configurado) a la que se manda al navegador tras un callback exitoso. */
  successUrl(ticket: string): string;
  /** URL absoluta (en el origen del panel configurado) para cualquier fallo. */
  failureUrl(): string;
}

const isUniqueViolation = (error: unknown): boolean =>
  (error as { name?: string }).name === "SequelizeUniqueConstraintError";

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function createGoogleLoginService(deps: GoogleLoginServiceDeps): GoogleLoginService {
  const { sequelize, clock, provider, ticket, auth } = deps;
  const lookups = deps.lookups ?? createLookups(sequelize);
  const appOrigin = new URL(deps.appBaseUrl).origin;

  /** Marca el ticket como canjeado: `false` si ya se uso. Fuera de toda transaccion de contexto (se confirma siempre). */
  async function claimTicket(nonce: string, expiresAtSeconds: number): Promise<boolean> {
    const now = clock.now();
    try {
      await LoginRateLimitModel.create({
        keyHash: hashRateLimitKey(deps.rateLimitSalt, SCOPES.googleTicketNonce, nonce),
        windowStart: new Date(expiresAtSeconds * 1000),
        attempts: 1,
        createdAt: now,
        updatedAt: now,
      });
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  type LinkOutcome = { kind: "ok"; userId: string; tenantId: string } | { kind: "rejected" };

  return {
    start(bh) {
      if (typeof bh !== "string" || !B64URL_43.test(bh)) return null;
      const state = randomBytes(32).toString("base64url");
      const nonce = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
      return {
        redirectUrl: provider.authorizationUrl({ state, nonce, codeChallenge }),
        cookieValue: `${state}.${nonce}.${verifier}.${bh}`,
      };
    },

    async handleCallback({ code, state, cookie }) {
      // 1. La cookie (state.nonce.verifier.bh) debe estar y venir bien formada; el `state` de la URL debe coincidir.
      const parts = (cookie ?? "").split(".");
      if (parts.length !== 4 || !parts.every((part) => B64URL_43.test(part))) {
        throw invalidCredentials();
      }
      const [cookieState, nonce, codeVerifier, bh] = parts as [string, string, string, string];
      if (typeof state !== "string" || !sameText(state, cookieState)) throw invalidCredentials();
      if (typeof code !== "string" || code.length === 0 || code.length > MAX_CODE_LENGTH) {
        throw invalidCredentials();
      }

      // 2. Google: canje del codigo (PKCE) y validacion del id_token (firma, iss, aud, exp, nonce).
      const identity = await provider.exchangeCode({ code, codeVerifier, nonce });
      if (!identity?.emailVerified) throw invalidCredentials();
      const email = EmailSchema.safeParse(identity.email);
      const sub = identity.sub;
      if (!email.success || sub.length === 0 || sub.length > 255) throw invalidCredentials();

      // 3. Busqueda previa al tenant: la funcion existente de D20 ampliada (solo usuarios activos). Sin altas propias.
      const found = await lookups.userByEmail(email.data);
      if (!found || found.role === "superadmin" || found.tenantId === null) {
        throw invalidCredentials();
      }
      const { id: userId, tenantId } = found;

      // 4. Apenas se conoce el tenant: transaccion con `SET LOCAL app.tenant_id` y RLS. Vinculo o verificacion del `sub`.
      let outcome: LinkOutcome;
      try {
        outcome = await withTenantContext(sequelize, tenantId, async (): Promise<LinkOutcome> => {
          const user = await UserModel.findOne({ where: { id: userId, tenantId } });
          if (!user?.isActive || user.role === "superadmin") return { kind: "rejected" };
          const tenant = await TenantModel.findOne({ where: { id: tenantId } });
          if (!tenantAllowsGoogleLogin(tenant)) return { kind: "rejected" };

          const linked = await readGoogleSub(sequelize, userId, tenantId);
          if (linked === null) {
            // Primera vez: el email verificado de Google identifica la cuenta y se guarda el `sub`.
            if (await linkGoogleSub(sequelize, userId, tenantId, sub)) {
              await writeAudit({
                userId,
                entity: "User",
                entityId: userId,
                action: "auth.google_linked",
                after: { method: "google" },
              });
              return { kind: "ok", userId, tenantId };
            }
            // Carrera: otro callback acaba de vincular. Se vuelve a leer y se exige que coincida.
            const winner = await readGoogleSub(sequelize, userId, tenantId);
            return winner !== null && sameText(winner, sub)
              ? { kind: "ok", userId, tenantId }
              : { kind: "rejected" };
          }
          if (sameText(linked, sub)) return { kind: "ok", userId, tenantId };
          // Un `sub` distinto en una cuenta ya vinculada: se rechaza y queda constancia (solo ids y una etiqueta).
          await writeAudit({
            userId,
            entity: "User",
            entityId: userId,
            action: "auth.google_rejected",
            after: { reason: "sub_mismatch" },
          });
          return { kind: "rejected" };
        });
      } catch (error) {
        // El `sub` ya pertenece a otro usuario (indice unico): mismo rechazo generico.
        if (isUniqueViolation(error)) throw invalidCredentials();
        throw error;
      }
      if (outcome.kind !== "ok") throw invalidCredentials();

      return { ticket: ticket.issue({ userId: outcome.userId, tenantId: outcome.tenantId, bh }) };
    },

    async exchange(value, binding) {
      const verified = ticket.verify(value);
      if (!verified) throw invalidCredentials();
      // Anti login CSRF: el ticket solo se canjea desde el navegador que inicio el flujo (su `binding` hasheado coincide con
      // el `bh` firmado dentro del ticket). Va ANTES de consumir el nonce: un canje ajeno no quema el ticket de la victima.
      if (!B64URL_43.test(binding)) throw invalidCredentials();
      const expectedBh = createHash("sha256").update(binding).digest("base64url");
      if (!sameText(expectedBh, verified.bh)) throw invalidCredentials();
      // Un ticket sirve UNA vez: el nonce se consume antes de abrir la sesion y se confirma aunque lo demas falle.
      if (!(await claimTicket(verified.nonce, verified.expiresAt))) throw invalidCredentials();
      const issued = await auth.openSessionForUser({
        userId: verified.userId,
        tenantId: verified.tenantId,
        method: "google",
      });
      if (!issued) throw invalidCredentials();
      return issued;
    },

    successUrl(value) {
      const url = new URL(PANEL_GOOGLE_HANDOFF_PATH, appOrigin);
      url.searchParams.set("ticket", value);
      return url.toString();
    },

    failureUrl() {
      return new URL(PANEL_GOOGLE_FAILURE_PATH, appOrigin).toString();
    },
  };
}
