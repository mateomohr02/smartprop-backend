import type { LoginResponse, SessionDto } from "@smartprop/shared";
import { Op, type Sequelize } from "sequelize";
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
  advanceTotpStep,
  markSessionMfa,
  readSessionMfa,
  withSuperadminContext,
  withSystemContext,
  withTenantContext,
  type TenancyContext,
} from "../../shared/tenancy/index.js";
import { writeAudit } from "./audit.js";
import { SCOPES, type AuthConfig } from "./auth.config.js";
import type { AuthObservability } from "./observability.js";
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

/**
 * Codigo TOTP incorrecto: mismo 401 generico, pero el desafio usado ya no sirve (un solo uso por intento)
 * y se entrega UNO NUEVO para reintentar sin volver a escribir la contrasena. El controlador lo manda en
 * `Set-Cookie`. El cuerpo es identico al de cualquier otro 401.
 */
export class TwoFactorRetryError extends CodedError {
  constructor(readonly nextChallenge: { value: string; maxAgeSeconds: number }) {
    super("Credenciales invalidas", 401, "UNAUTHORIZED");
    this.name = "TwoFactorRetryError";
  }
}

/**
 * Un refresh ya rotado se presento de nuevo dentro de la ventana de gracia: carrera legitima (dos pedidos
 * simultaneos del mismo navegador). 401 SIN revocar la sesion y SIN borrar las cookies: la rotacion que
 * gano ya dejo las nuevas en el navegador.
 */
export class RefreshRaceError extends CodedError {
  constructor() {
    super("No autenticado", 401, "UNAUTHORIZED");
    this.name = "RefreshRaceError";
  }
}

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
  /** Conteos tecnicos sin datos personales (carreras de refresh). Opcional. */
  observability?: Pick<AuthObservability, "recordRefreshRace">;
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

  const isUniqueViolation = (error: unknown): boolean =>
    (error as { name?: string }).name === "SequelizeUniqueConstraintError";

  /**
   * Consume el nonce de un desafio de 2FA: `false` si ya se uso (desafio repetido). Va FUERA de cualquier
   * transaccion de contexto, asi que se confirma aunque el intento termine mal. La ventana es el
   * vencimiento del desafio: el worker de limpieza (retencion 24 h) lo conserva mas de lo que hace falta.
   */
  async function claimChallengeNonce(nonce: string, expiresAtSeconds: number): Promise<boolean> {
    const keyHash = hashRateLimitKey(deps.rateLimitSalt, SCOPES.twoFactorNonce, nonce);
    const now = clock.now();
    try {
      await LoginRateLimitModel.create({
        keyHash,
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

  const lockKeyHash = (userId: string): string =>
    hashRateLimitKey(deps.rateLimitSalt, SCOPES.twoFactorLock, userId);

  /** Segundos que faltan para que termine el bloqueo del 2FA del usuario; 0 si no esta bloqueado. */
  async function twoFactorLockRemaining(userId: string): Promise<number> {
    const now = clock.now().getTime();
    const lock = await LoginRateLimitModel.findOne({
      where: {
        keyHash: lockKeyHash(userId),
        windowStart: { [Op.gt]: new Date(now - config.twoFactorLockMs) },
      },
      order: [["windowStart", "DESC"]],
    });
    if (!lock) return 0;
    return Math.max(
      1,
      Math.ceil((lock.windowStart.getTime() + config.twoFactorLockMs - now) / 1000),
    );
  }

  async function placeTwoFactorLock(userId: string): Promise<void> {
    const now = clock.now();
    try {
      await LoginRateLimitModel.create({
        keyHash: lockKeyHash(userId),
        windowStart: now,
        attempts: 1,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }

  /**
   * Auditoria de un login de superadmin con contrasena incorrecta, previa al 2FA: se escribe con el
   * contexto `system` (puede INSERTAR eventos globales; el superadmin todavia no esta autenticado). Para
   * que el tiempo no delate ni cual es la cuenta del superadmin ni si el email existe, TODA contrasena
   * incorrecta (cuenta existente o no) abre el mismo contexto; solo la del superadmin deja la fila.
   */
  async function afterFailedPassword(found: { id: string; role: string } | null): Promise<void> {
    await withSystemContext(sequelize, async () => {
      if (found?.role === "superadmin") {
        await writeAudit({
          userId: found.id,
          entity: "User",
          entityId: found.id,
          action: "auth.superadmin_login_failed",
          after: { reason: "invalid_password" },
        });
      } else {
        // `system` puede listar Tenant (D20): una consulta minima, de costo parecido al INSERT de arriba.
        await TenantModel.findOne({ attributes: ["id"] });
      }
    });
  }

  return {
    // ---------------------------------------------------------------- login (L12)
    async login({ email, password }) {
      // El rate limit por IP y por email ya corrio (middleware) ANTES de llegar aca.
      const found = await lookups.userByEmail(email);
      // Con email inexistente se compara igual contra un hash ficticio del mismo costo: tiempo parejo.
      const hash = found?.passwordHash ?? (await getDummyPasswordHash(config.bcryptCost));
      const passwordOk = await verifyPassword(password, hash);
      if (!found || !passwordOk) {
        await afterFailedPassword(found);
        throw invalidCredentials();
      }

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
      const verified = challengeValue ? challenge.verify(challengeValue) : null;
      if (!verified) throw invalidCredentials();
      const { userId, nonce, expiresAt } = verified;

      // M2 · bloqueo vigente (10 fallos acumulados en 24 h): ni se mira el codigo. El desafio no se
      // consume; ademas ya no hay forma de obtener otro sin volver a escribir la contrasena.
      const lockedFor = await twoFactorLockRemaining(userId);
      if (lockedFor > 0) throw new RateLimitedError(lockedFor);

      // M2 · un desafio sirve para UN intento. Quien repita uno ya usado no quema los intentos del
      // superadmin (el rate limit de abajo) ni prueba codigos en paralelo con una cookie copiada.
      if (!(await claimChallengeNonce(nonce, expiresAt))) throw invalidCredentials();

      // Intentos de codigo limitados por usuario, antes de mirar el codigo.
      const attempt = await limiter.consume({
        scope: SCOPES.twoFactorUser,
        value: userId,
        limit: config.twoFactorMaxAttempts,
        windowMs: config.twoFactorWindowMs,
      });
      if (!attempt.allowed) throw new RateLimitedError(attempt.retryAfter);

      const principal: Principal = { userId, tenantId: null };
      type Outcome =
        | { kind: "ok"; issued: IssuedSession }
        | { kind: "invalid" }
        | { kind: "wrong"; locked: boolean };
      // `app.role = 'superadmin'` y `app.user_id` se fijan aca porque la firma del desafio es valida y
      // la contrasena ya se verifico; el codigo TOTP se comprueba DENTRO, antes de emitir nada. Todos
      // los desenlaces RETORNAN (no lanzan): la auditoria y los contadores se confirman siempre.
      const outcome = await withSuperadminContext(
        sequelize,
        async (): Promise<Outcome> => {
          const user = await UserModel.findOne({ where: { id: userId } });
          if (user?.role !== "superadmin" || !user.isActive || !user.totpSecretEnc) {
            return { kind: "invalid" };
          }
          const secret = decodeBase32(cipher.decrypt(user.totpSecretEnc, totpAad(user.id)));
          const step = matchTotp(secret, code, clock.now().getTime(), config.totpWindow);
          // B4 · el paso debe ser MAYOR que el ultimo usado: un codigo ya usado (o anterior al ultimo)
          // no sirve ni dentro de su ventana de validez. Compare-and-set atomico en la base.
          const accepted = step !== null && (await advanceTotpStep(sequelize, user.id, step));

          if (accepted) {
            const now = clock.now();
            const refresh = await insertRefreshToken(principal, {
              expiresAt: new Date(now.getTime() + config.refreshTtlDays * DAY_MS),
            });
            // B3 · la sesion nace con la marca de 2FA; la rotacion la hereda y `authenticate` la exige.
            await markSessionMfa(sequelize, refresh.id, user.id, now);
            await writeAudit({
              userId: user.id,
              entity: "User",
              entityId: user.id,
              action: "auth.2fa_succeeded",
            });
            await writeAudit({
              userId: user.id,
              entity: "User",
              entityId: user.id,
              action: "auth.superadmin_login",
              after: { mfa: true },
            });
            await limiter.reset(SCOPES.loginEmail, normalizeEmailKey(user.emailNorm));
            // Un 2FA exitoso reinicia el contador de fallos acumulados: el bloqueo es por fallos SEGUIDOS
            // sin un acierto en medio, no por los de toda la historia de la cuenta (ver README, "2FA").
            await limiter.reset(SCOPES.twoFactorFailures, user.id);
            return { kind: "ok", issued: buildIssued(user, null, refresh) };
          }

          // Codigo incorrecto, vencido, o ya usado. Solo IDs y una razon tecnica; nunca el codigo.
          await writeAudit({
            userId: user.id,
            entity: "User",
            entityId: user.id,
            action: "auth.2fa_failed",
            after: { reason: step === null ? "invalid_code" : "code_reused" },
          });
          const failures = await limiter.consume({
            scope: SCOPES.twoFactorFailures,
            value: user.id,
            limit: config.twoFactorDailyMaxFailures,
            windowMs: config.twoFactorDailyWindowMs,
          });
          const locked = !failures.allowed || failures.remaining === 0;
          if (locked) {
            await placeTwoFactorLock(user.id);
            // El contador arranca de cero: durante el bloqueo no se cuentan fallos (se corta antes), asi que
            // al vencer la hora el usuario tiene otra tanda completa y no vuelve a bloquearse al primer fallo.
            await limiter.reset(SCOPES.twoFactorFailures, user.id);
            await writeAudit({
              userId: user.id,
              entity: "User",
              entityId: user.id,
              action: "auth.2fa_locked",
            });
          }
          return { kind: "wrong", locked };
        },
        { userId },
      );
      if (outcome.kind === "invalid") throw invalidCredentials();
      if (outcome.kind === "wrong") {
        // Bloqueado: se invalida el desafio (no se entrega otro) y hay que volver a escribir la contrasena.
        if (outcome.locked) throw invalidCredentials();
        throw new TwoFactorRetryError(challenge.issue(userId));
      }
      await limiter.reset(SCOPES.twoFactorUser, userId);
      return outcome.issued;
    },

    // ---------------------------------------------------------------- refresh rotativo (SEC-05)
    async refresh(refreshToken) {
      if (!refreshToken) throw unauthorized();
      const found = await lookups.refreshToken(hashToken(refreshToken));
      if (!found) throw unauthorized();

      const principal: Principal = { userId: found.userId, tenantId: found.tenantId };
      type Outcome =
        { kind: "ok"; issued: IssuedSession } | { kind: "rejected" } | { kind: "race" };

      const outcome = await inPrincipalContext(principal, async (): Promise<Outcome> => {
        const now = clock.now();
        // Se bloquea la fila: dos refresh simultaneos con el mismo token no pueden rotarlo ambos.
        const row = await RefreshTokenModel.findOne({
          where: { id: found.id, ...ownerWhere(principal) },
          lock: true,
        });
        if (!row) return { kind: "rejected" };

        if (row.revokedAt) {
          // M1 · ventana de gracia: el token se roto hace instantes (tiene `replacedBy`) y alguien lo
          // presenta otra vez. Es la carrera de dos pedidos simultaneos del mismo navegador, no un robo:
          // 401 sin tocar la familia. Un token revocado por logout o por reutilizacion no tiene
          // `replacedBy` y nunca entra aca.
          const graceMs = config.refreshReuseGraceSeconds * 1000;
          if (row.replacedBy && now.getTime() - row.revokedAt.getTime() < graceMs) {
            return { kind: "race" };
          }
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

        // B3 · la marca de 2FA de un superadmin NO se regenera aca: la escribe unicamente `verifyTwoFactor`,
        // tras validar el codigo, y cada rotacion la hereda. Una sesion de superadmin sin ella (fila
        // anomala) no se renueva.
        const mfaVerifiedAt =
          principal.tenantId === null ? await readSessionMfa(sequelize, row.id, row.userId) : null;
        if (principal.tenantId === null && !mfaVerifiedAt) return { kind: "rejected" };

        // Rotacion: el nuevo conserva la familia y el vencimiento ABSOLUTO de la sesion (no se alarga
        // sin limite); el anterior queda revocado y apunta al nuevo.
        const next = await insertRefreshToken(principal, {
          familyId: row.familyId,
          expiresAt: row.expiresAt,
        });
        row.revokedAt = now;
        row.replacedBy = next.id;
        await row.save();
        if (mfaVerifiedAt) await markSessionMfa(sequelize, next.id, user.id, mfaVerifiedAt);
        return { kind: "ok", issued: buildIssued(user, tenant, next) };
      });

      if (outcome.kind === "race") {
        deps.observability?.recordRefreshRace(found.userId);
        throw new RefreshRaceError();
      }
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
