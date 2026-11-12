import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import { Op, type Sequelize } from "sequelize";
import { InvitationModel } from "../../db/models/invitation.model.js";
import { PasswordResetTokenModel } from "../../db/models/password-reset-token.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { UserModel } from "../../db/models/user.model.js";
import { createLookups, type Lookups } from "../../db/lookups/index.js";
import type { Clock } from "../../shared/clock/index.js";
import {
  exceedsPasswordBytes,
  generateOpaqueToken,
  hashPassword,
  hashToken,
  PASSWORD_MAX_BYTES,
} from "../../shared/crypto/index.js";
import { CodedError, validationError } from "../../shared/http/errors.js";
import { enqueue } from "../../shared/outbox/index.js";
import { withTenantContext } from "../../shared/tenancy/index.js";
import { writeAudit } from "./audit.js";
import type { AuthConfig } from "./auth.config.js";
import { createDurationPadding, type DurationPadding } from "./duration-padding.js";
import { revokeAllSessions } from "./session.repository.js";

const FIVE_MINUTES_MS = 5 * 60 * 1000;

/**
 * B1 · bcrypt ignora todo lo que pasa de 72 bytes: se rechaza (422) en vez de truncar en silencio. Mide
 * BYTES de UTF-8, no caracteres (un caracter acentuado o un emoji ocupan 2 a 4).
 */
function assertPasswordBytes(password: string): void {
  if (exceedsPasswordBytes(password)) {
    throw validationError([
      {
        field: "password",
        message: `La contraseña no puede superar ${PASSWORD_MAX_BYTES} bytes (los caracteres con acento o los emojis ocupan mas de uno)`,
      },
    ]);
  }
}

/** D21.4 · mensaje de contrato del 409 al aceptar una invitacion con un email que ya tiene cuenta. */
export const EMAIL_ALREADY_REGISTERED_MESSAGE =
  "Ya existe una cuenta con este email. Pida que lo inviten con otro email o inicie sesion si ya tiene acceso.";

/** Token de invitacion o de recuperacion no valido, vencido o ya usado: el mismo error en los tres casos. */
const invalidLink = (): CodedError =>
  validationError([{ field: "token", message: "El enlace no es valido o ya vencio" }]);

export interface CredentialsServiceDeps {
  sequelize: Sequelize;
  clock: Clock;
  config: AuthConfig;
  logger?: Pick<Logger, "error">;
  /** Solo pruebas. */
  lookups?: Lookups;
  /** Solo pruebas: relleno de tiempo de `forgot` inyectado (para observar que muestras registra). */
  forgotPadding?: DurationPadding;
}

export interface IssuedToken {
  /** Valor en claro: se manda por email; la base guarda solo su hash. */
  token: string;
  expiresAt: Date;
}

export interface CredentialsService {
  acceptInvitation(input: { token: string; password: string }): Promise<void>;
  requestPasswordReset(input: { email: string }): Promise<void>;
  resetPassword(input: { token: string; password: string }): Promise<void>;
  /**
   * PUNTO DE EXTENSION para el handler del email `invitation` (otro hito). El outbox solo lleva el id de
   * la invitacion, asi que el token en claro se genera al enviar: reemplaza el hash provisional de la
   * invitacion y devuelve el valor para el enlace. `null` si ya no corresponde enviarlo.
   */
  issueInvitationToken(input: {
    tenantId: string;
    invitationId: string;
  }): Promise<IssuedToken | null>;
  /**
   * PUNTO DE EXTENSION para el handler del email `password_reset`: genera el token (alta entropia, solo
   * se guarda el hash, vence a los 30 min, un solo uso) y deja sin efecto los anteriores sin usar.
   * `null` si el usuario ya no esta activo.
   */
  issuePasswordResetToken(input: { tenantId: string; userId: string }): Promise<IssuedToken | null>;
}

export function createCredentialsService(deps: CredentialsServiceDeps): CredentialsService {
  const { sequelize, clock, config } = deps;
  const lookups = deps.lookups ?? createLookups(sequelize);
  const forgotDurations =
    deps.forgotPadding ??
    createDurationPadding({
      floorMs: config.forgotMinDurationMs,
      ceilingMs: config.forgotMaxDurationMs,
    });

  return {
    // ------------------------------------------------------------ aceptar invitacion
    async acceptInvitation({ token, password }) {
      assertPasswordBytes(password);
      const found = await lookups.invitation(hashToken(token));
      const now = clock.now();
      if (!found || found.acceptedAt || found.expiresAt.getTime() <= now.getTime()) {
        throw invalidLink();
      }
      const passwordHash = await hashPassword(password, config.bcryptCost);

      // Desde aca todo corre bajo el tenant de la invitacion y RLS. Rol, tenant, email y nombre salen de
      // la invitacion: nada de eso viene del cuerpo.
      await withTenantContext(sequelize, found.tenantId, async () => {
        const invitation = await InvitationModel.findOne({
          where: { id: found.id, tenantId: found.tenantId, acceptedAt: null },
          lock: true,
        });
        if (!invitation || invitation.expiresAt.getTime() <= now.getTime()) throw invalidLink();
        const tenant = await TenantModel.findOne({ where: { id: found.tenantId } });
        if (!tenant || tenant.status === "purged") throw invalidLink();

        let user: UserModel;
        try {
          user = await UserModel.create({
            tenantId: invitation.tenantId,
            role: invitation.role,
            email: invitation.emailNorm,
            emailNorm: invitation.emailNorm,
            name: invitation.name,
            passwordHash,
            totpSecretEnc: null,
          });
        } catch (error) {
          if ((error as { name?: string }).name === "SequelizeUniqueConstraintError") {
            // D21.4 · el rechazo llega al aceptar. El mensaje es para el invitado y NO revela en que
            // inmobiliaria existe la cuenta (ni siquiera si es esta). La transaccion hace rollback: la
            // invitacion NO se consume y quien invito la sigue viendo "pendiente".
            throw new CodedError(EMAIL_ALREADY_REGISTERED_MESSAGE, 409, "CONFLICT");
          }
          throw error;
        }
        invitation.acceptedAt = now;
        await invitation.save();
        await writeAudit({
          userId: user.id,
          entity: "Invitation",
          entityId: invitation.id,
          action: "auth.invitation_accepted",
          after: { role: user.role },
        });
      });
    },

    // ------------------------------------------------------------ recuperar contrasena (T8)
    async requestPasswordReset({ email }) {
      const started = performance.now();
      // Solo el trabajo del camino REAL (cuenta existente, sin error) alimenta el p99 del relleno. Si lo
      // alimentaran tambien los pedidos con cuenta inexistente, quien manda una inundacion de emails
      // inventados (rapidos) bajaria el objetivo hasta el piso y volveria medible la diferencia.
      let realPathElapsed: number | undefined;
      try {
        const found = await lookups.userByEmail(email);
        // Solo usuarios de un tenant (el token lleva `tenantId`); el superadmin no se recupera por aca.
        if (found?.tenantId && found.role !== "superadmin") {
          const { id: userId, tenantId } = found;
          await withTenantContext(sequelize, tenantId, async () => {
            // Una ventana de 5 minutos por usuario: pedir el enlace muchas veces no manda muchos emails.
            const bucket = Math.floor(clock.now().getTime() / FIVE_MINUTES_MS);
            await enqueue(
              {
                type: "email",
                idempotencyKey: `password-reset:${userId}:${bucket}`,
                payload: { template: "password_reset", userId },
              },
              clock,
            );
          });
          realPathElapsed = performance.now() - started;
        } else {
          // B7 · cuenta inexistente (o sin recuperacion): trabajo EQUIVALENTE en vez de solo esperar. Misma
          // busqueda, misma transaccion con contexto de tenant y una consulta; sin filas ni efectos.
          const decoyTenantId = randomUUID();
          await withTenantContext(sequelize, decoyTenantId, async () => {
            await UserModel.findOne({
              where: { id: randomUUID(), tenantId: decoyTenantId },
              attributes: ["id"],
            });
          });
        }
      } catch (error) {
        // Un fallo no puede distinguir a una cuenta existente de una inexistente: se registra el tipo
        // del error (sin datos) y la respuesta sigue siendo la generica.
        deps.logger?.error(
          { errorName: error instanceof Error ? error.name : "unknown" },
          "password reset request failed",
        );
      }
      // Tiempo parejo: la respuesta se rellena hasta el p99 del camino real (con piso `forgotMinDurationMs`
      // y techo `forgotMaxDurationMs`), exista o no la cuenta. El trabajo ficticio NO entra en la muestra.
      const elapsed = performance.now() - started;
      if (realPathElapsed !== undefined) forgotDurations.record(realPathElapsed);
      const remaining = forgotDurations.target() - elapsed;
      if (remaining > 0) await delay(remaining);
    },

    async resetPassword({ token, password }) {
      assertPasswordBytes(password);
      const found = await lookups.passwordReset(hashToken(token));
      const now = clock.now();
      if (!found || found.usedAt || found.expiresAt.getTime() <= now.getTime()) {
        throw invalidLink();
      }
      const passwordHash = await hashPassword(password, config.bcryptCost);

      await withTenantContext(sequelize, found.tenantId, async () => {
        const reset = await PasswordResetTokenModel.findOne({
          where: { id: found.id, tenantId: found.tenantId, usedAt: null },
          lock: true,
        });
        if (!reset || reset.expiresAt.getTime() <= now.getTime()) throw invalidLink();
        const user = await UserModel.findOne({
          where: { id: reset.userId, tenantId: found.tenantId },
        });
        if (!user?.isActive) throw invalidLink();

        user.passwordHash = passwordHash;
        await user.save();
        reset.usedAt = now;
        await reset.save();
        // Cualquier otro enlace de recuperacion pendiente del usuario queda sin efecto.
        await PasswordResetTokenModel.update(
          { usedAt: now },
          { where: { tenantId: found.tenantId, userId: user.id, usedAt: null } },
        );
        // Cambiar la contrasena cierra TODAS las sesiones: refresh tokens revocados, y con ellos los
        // access tokens vivos (su `sid` deja de tener una sesion viva).
        await revokeAllSessions({ userId: user.id, tenantId: found.tenantId }, now);
        await writeAudit({
          userId: user.id,
          entity: "User",
          entityId: user.id,
          action: "auth.password_reset",
        });
        // Aviso por email de que la contrasena cambio (solo IDs; el handler llega en otro hito).
        await enqueue(
          {
            type: "email",
            idempotencyKey: `password-changed:${reset.id}`,
            payload: { template: "password_changed", userId: user.id },
          },
          clock,
        );
      });
    },

    // ------------------------------------------------------------ puntos de extension del email
    async issueInvitationToken({ tenantId, invitationId }) {
      return withTenantContext(sequelize, tenantId, async () => {
        const now = clock.now();
        const invitation = await InvitationModel.findOne({
          where: { id: invitationId, tenantId, acceptedAt: null },
          lock: true,
        });
        if (!invitation || invitation.expiresAt.getTime() <= now.getTime()) return null;
        const token = generateOpaqueToken();
        invitation.tokenHash = hashToken(token);
        await invitation.save();
        return { token, expiresAt: invitation.expiresAt };
      });
    },

    async issuePasswordResetToken({ tenantId, userId }) {
      return withTenantContext(sequelize, tenantId, async () => {
        const now = clock.now();
        const user = await UserModel.findOne({ where: { id: userId, tenantId } });
        if (!user?.isActive) return null;
        // Un solo enlace vigente por usuario: los anteriores sin usar dejan de servir.
        await PasswordResetTokenModel.update(
          { usedAt: now },
          { where: { tenantId, userId, usedAt: null, expiresAt: { [Op.gt]: now } } },
        );
        const token = generateOpaqueToken();
        const expiresAt = new Date(now.getTime() + config.passwordResetTtlMs);
        await PasswordResetTokenModel.create({
          tenantId,
          userId,
          tokenHash: hashToken(token),
          expiresAt,
        });
        return { token, expiresAt };
      });
    },
  };
}
