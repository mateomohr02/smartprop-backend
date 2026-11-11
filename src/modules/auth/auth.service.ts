import type { LoginResponse, SessionDto } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { LoginRateLimitModel } from "../../db/models/login-rate-limit.model.js";
import { RefreshTokenModel } from "../../db/models/refresh-token.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { UserModel } from "../../db/models/user.model.js";
import { createLookups, type Lookups } from "../../db/lookups/index.js";
import type { Clock } from "../../shared/clock/index.js";
import {
  decodeBase32,
  getDummyPasswordHash,
  hashToken,
  matchTotp,
  totpAad,
  verifyPassword,
  type Cipher,
} from "../../shared/crypto/index.js";
import { CodedError, unauthorized } from "../../shared/http/errors.js";
import type { ChallengeService, JwtService } from "../../shared/jwt/index.js";
import {
  hashRateLimitKey,
  normalizeEmailKey,
  RateLimitedError,
  type RateLimiter,
} from "../../shared/ratelimit/index.js";
import {
  withSuperadminContext,
  withTenantContext,
  type TenancyContext,
} from "../../shared/tenancy/index.js";
import { writeAudit } from "./audit.js";
import { SCOPES, type AuthConfig } from "./auth.config.js";
import { toSessionDto } from "./session.mapper.js";
import {
  insertRefreshToken,
  ownerWhere,
  revokeAllSessions,
  revokeFamily,
  type NewRefreshToken,
  type Principal,
} from "./session.repository.js";

const DAY_MS = 86_400_000;

/** El mismo error ante credenciales invalidas, usuario inexistente, inactivo o codigo incorrecto (T7, SEC-14). */
export const invalidCredentials = (): CodedError =>
  new CodedError("Credenciales invalidas", 401, "UNAUTHORIZED");

export interface AuthServiceDeps {
  sequelize: Sequelize;
  jwt: JwtService;
  challenge: ChallengeService;
  cipher: Cipher;
  clock: Clock;
  limiter: RateLimiter;
  /** Misma sal del rate limiter: se usa para marcar los codigos TOTP ya usados. */
  rateLimitSalt: string;
  config: AuthConfig;
  /** Solo pruebas. */
  lookups?: Lookups;
}

/** Lo que el controlador convierte en cookies y cuerpo. Los tokens nunca van al cuerpo. */
export interface IssuedSession {
  accessToken: string;
  refreshToken: string;
  accessMaxAgeSeconds: number;
  refreshMaxAgeSeconds: number;
  response: Extract<LoginResponse, { requiresTwoFactor: false }>;
}

export type LoginOutcome =
  | { kind: "two_factor"; challenge: { value: string; maxAgeSeconds: number } }
  | { kind: "session"; issued: IssuedSession };

type ContextResult<T> = { value: T };

export interface AuthService {
  login(input: { email: string; password: string }): Promise<LoginOutcome>;
  verifyTwoFactor(input: { challenge: string | undefined; code: string }): Promise<IssuedSession>;
  refresh(refreshToken: string | undefined): Promise<IssuedSession>;
  logout(refreshToken: string | undefined): Promise<void>;
}

export function createAuthService(deps: AuthServiceDeps): AuthService {
  const { sequelize, jwt, challenge, cipher, clock, limiter, config } = deps;
  const lookups = deps.lookups ?? createLookups(sequelize);

  /** Abre el contexto que corresponde: el del tenant, o el del superadmin ya autenticado con 2FA. */
  function inPrincipalContext<T>(
    principal: Principal,
    fn: (context: TenancyContext) => Promise<T>,
  ): Promise<T> {
    return principal.tenantId
      ? withTenantContext(sequelize, principal.tenantId, fn)
      : withSuperadminContext(sequelize, fn, { userId: principal.userId });
  }

  /** Firma el access token y arma la respuesta de sesion. `family` ata el token a la sesion. */
  function buildIssued(
    user: UserModel,
    tenant: TenantModel | null,
    refresh: NewRefreshToken,
  ): IssuedSession {
    const session: SessionDto = toSessionDto(user, tenant);
    const isSuperadmin = user.role === "superadmin";
    // `mfa` solo se firma para el superadmin y solo se llega aca tras verificar el TOTP (login/2fa) o
    // al rotar un refresh de una sesion que ya nacio con 2FA: ver `refresh`.
    const accessToken = jwt.sign({
      sub: user.id,
      tid: user.tenantId,
      role: user.role,
      sid: refresh.familyId,
      ...(isSuperadmin ? { mfa: true as const } : {}),
    });
    return {
      accessToken,
      refreshToken: refresh.token,
      accessMaxAgeSeconds: config.accessTtlSeconds,
      refreshMaxAgeSeconds: Math.max(
        1,
        Math.floor((refresh.expiresAt.getTime() - clock.now().getTime()) / 1000),
      ),
      response: {
        requiresTwoFactor: false,
        redirectTo: isSuperadmin ? "/admin" : "/panel",
        session,
      },
    };
  }

  /** `purged`: datos anonimizados, no hay sesion posible. El resto de los estados entra (L12). */
  const tenantAllowsLogin = (tenant: TenantModel | null): tenant is TenantModel =>
    tenant !== null && tenant.status !== "purged";

  /** Marca un paso TOTP como usado. `false` si ya lo estaba (reutilizacion del mismo codigo). */
  async function claimTotpStep(userId: string, step: number): Promise<boolean> {
    const keyHash = hashRateLimitKey(deps.rateLimitSalt, SCOPES.totpUsed, `${userId}:${step}`);
    const now = clock.now();
    try {
      // Unica por (keyHash, windowStart): la segunda insercion del mismo paso choca. La ventana es el
      // propio paso (30 s), asi el worker de limpieza (retencion 24 h) la conserva mas que sobra.
      await LoginRateLimitModel.create({
        keyHash,
        windowStart: new Date(step * 30_000),
        attempts: 1,
        createdAt: now,
        updatedAt: now,
      });
      return true;
    } catch (error) {
      if ((error as { name?: string }).name === "SequelizeUniqueConstraintError") return false;
      throw error;
    }
  }

  return {
    // ---------------------------------------------------------------- login (L12)
    async login({ email, password }) {
      // El rate limit por IP y por email ya corrio (middleware) ANTES de llegar aca.
      const found = await lookups.userByEmail(email);
      // Con email inexistente se compara igual contra un hash ficticio del mismo costo: tiempo parejo.
      const hash = found?.passwordHash ?? (await getDummyPasswordHash(config.bcryptCost));
      const passwordOk = await verifyPassword(password, hash);
      if (!found || !passwordOk) throw invalidCredentials();

      if (found.requiresTotp || found.role === "superadmin") {
        // Contrasena correcta de un superadmin: todavia NO hay sesion ni tokens, solo un desafio.
        return { kind: "two_factor", challenge: challenge.issue(found.id) };
      }
      const tenantId = found.tenantId;
      if (!tenantId) throw invalidCredentials();

      const result = await withTenantContext(
        sequelize,
        tenantId,
        async (): Promise<ContextResult<IssuedSession | null>> => {
          const user = await UserModel.findOne({ where: { id: found.id, tenantId } });
          if (!user?.isActive) return { value: null };
          const tenant = await TenantModel.findOne({ where: { id: tenantId } });
          if (!tenantAllowsLogin(tenant)) return { value: null };
          const refresh = await insertRefreshToken(
            { userId: user.id, tenantId },
            { expiresAt: new Date(clock.now().getTime() + config.refreshTtlDays * DAY_MS) },
          );
          return { value: buildIssued(user, tenant, refresh) };
        },
      );
      if (!result.value) throw invalidCredentials();
      // Login correcto: el contador por email vuelve a cero (el bloqueo cuenta fallos).
      await limiter.reset(SCOPES.loginEmail, normalizeEmailKey(email));
      return { kind: "session", issued: result.value };
    },

    // ---------------------------------------------------------------- 2FA del superadmin
    async verifyTwoFactor({ challenge: challengeValue, code }) {
      const userId = challengeValue ? challenge.verify(challengeValue) : null;
      if (!userId) throw invalidCredentials();

      // Intentos de codigo limitados por usuario, antes de mirar el codigo.
      const attempt = await limiter.consume({
        scope: SCOPES.twoFactorUser,
        value: userId,
        limit: config.twoFactorMaxAttempts,
        windowMs: config.twoFactorWindowMs,
      });
      if (!attempt.allowed) throw new RateLimitedError(attempt.retryAfter);

      const principal: Principal = { userId, tenantId: null };
      // `app.role = 'superadmin'` y `app.user_id` se fijan aca porque la firma del desafio es valida y
      // la contrasena ya se verifico; el codigo TOTP se comprueba DENTRO, antes de emitir nada.
      const result = await withSuperadminContext(
        sequelize,
        async (): Promise<ContextResult<IssuedSession | null>> => {
          const user = await UserModel.findOne({ where: { id: userId } });
          if (user?.role !== "superadmin" || !user.isActive || !user.totpSecretEnc) {
            return { value: null };
          }
          const secret = decodeBase32(cipher.decrypt(user.totpSecretEnc, totpAad(user.id)));
          const step = matchTotp(secret, code, clock.now().getTime(), config.totpWindow);
          if (step === null) return { value: null };
          // El mismo codigo no sirve dos veces (ni dentro de su ventana de validez).
          if (!(await claimTotpStep(user.id, step))) return { value: null };

          const refresh = await insertRefreshToken(principal, {
            expiresAt: new Date(clock.now().getTime() + config.refreshTtlDays * DAY_MS),
          });
          await limiter.reset(SCOPES.loginEmail, normalizeEmailKey(user.emailNorm));
          return { value: buildIssued(user, null, refresh) };
        },
        { userId },
      );
      if (!result.value) throw invalidCredentials();
      await limiter.reset(SCOPES.twoFactorUser, userId);
      return result.value;
    },

    // ---------------------------------------------------------------- refresh rotativo (SEC-05)
    async refresh(refreshToken) {
      if (!refreshToken) throw unauthorized();
      const found = await lookups.refreshToken(hashToken(refreshToken));
      if (!found) throw unauthorized();

      const principal: Principal = { userId: found.userId, tenantId: found.tenantId };
      type Outcome = { kind: "ok"; issued: IssuedSession } | { kind: "rejected" };

      const outcome = await inPrincipalContext(principal, async (): Promise<Outcome> => {
        const now = clock.now();
        // Se bloquea la fila: dos refresh simultaneos con el mismo token no pueden rotarlo ambos.
        const row = await RefreshTokenModel.findOne({
          where: { id: found.id, ...ownerWhere(principal) },
          lock: true,
        });
        if (!row) return { kind: "rejected" };

        if (row.revokedAt) {
          // Un token ya rotado (o revocado) se presento otra vez: alguien lo copio. Se revoca TODA la
          // sesion, asi quien tenga el token nuevo tambien pierde el acceso. Este cambio se confirma.
          const revoked = await revokeFamily(principal, row.familyId, now);
          // Se audita solo si la sesion seguia viva: presentar de nuevo un token de una sesion ya
          // cerrada no es un hecho nuevo.
          if (revoked > 0) {
            await writeAudit({
              userId: row.userId,
              entity: "User",
              entityId: row.userId,
              action: "auth.refresh_reuse_detected",
            });
          }
          return { kind: "rejected" };
        }
        if (row.expiresAt.getTime() <= now.getTime()) return { kind: "rejected" };

        const user = await UserModel.findOne({
          where: principal.tenantId
            ? { id: row.userId, tenantId: principal.tenantId }
            : { id: row.userId },
        });
        // SEC-05: usuario desactivado (o inconsistente): se rechaza y se cierran sus sesiones.
        if (!user?.isActive || (user.role === "superadmin") !== (principal.tenantId === null)) {
          await revokeAllSessions(principal, now);
          return { kind: "rejected" };
        }
        let tenant: TenantModel | null = null;
        if (principal.tenantId) {
          tenant = await TenantModel.findOne({ where: { id: principal.tenantId } });
          if (!tenantAllowsLogin(tenant)) return { kind: "rejected" };
        }

        // Rotacion: el nuevo conserva la familia y el vencimiento ABSOLUTO de la sesion (no se alarga
        // sin limite); el anterior queda revocado y apunta al nuevo.
        const next = await insertRefreshToken(principal, {
          familyId: row.familyId,
          expiresAt: row.expiresAt,
        });
        row.revokedAt = now;
        row.replacedBy = next.id;
        await row.save();
        // La marca de 2FA de un superadmin no se regenera aca: el unico lugar que crea el primer token
        // de una sesion de superadmin es `verifyTwoFactor`, tras validar el codigo. Esta sesion ya la
        // tiene; `buildIssued` la repite en el nuevo access token.
        return { kind: "ok", issued: buildIssued(user, tenant, next) };
      });

      if (outcome.kind === "rejected") throw unauthorized();
      return outcome.issued;
    },

    // ---------------------------------------------------------------- logout
    async logout(refreshToken) {
      // Idempotente y sin oraculo: con o sin token valido, el llamador responde lo mismo.
      if (!refreshToken) return;
      const found = await lookups.refreshToken(hashToken(refreshToken));
      if (!found) return;
      const principal: Principal = { userId: found.userId, tenantId: found.tenantId };
      await inPrincipalContext(principal, async () => {
        const row = await RefreshTokenModel.findOne({
          where: { id: found.id, ...ownerWhere(principal) },
        });
        if (row) await revokeFamily(principal, row.familyId, clock.now());
      });
    },
  };
}
