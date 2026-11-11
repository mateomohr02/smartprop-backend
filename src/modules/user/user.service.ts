import type { InviteUserInput, UpdateUserInput, UserDto } from "@smartprop/shared";
import { Op } from "sequelize";
import { InvitationModel } from "../../db/models/invitation.model.js";
import { UserModel } from "../../db/models/user.model.js";
import type { Clock } from "../../shared/clock/index.js";
import { generateOpaqueToken, hashToken, verifyPassword } from "../../shared/crypto/index.js";
import { CodedError, notFound, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { enqueue } from "../../shared/outbox/index.js";
import { RateLimitedError, type RateLimiter } from "../../shared/ratelimit/index.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import { writeAudit } from "../auth/audit.js";
import { revokeAllSessions } from "../auth/session.repository.js";
import { toUserDto } from "../auth/session.mapper.js";
import type { InvitationDto, TransferOwnershipInput } from "./user.schemas.js";

const DAY_MS = 86_400_000;
/** Tope defensivo del listado (las inmobiliarias de este segmento tienen pocos usuarios). */
const MAX_LISTED_USERS = 500;

const conflict = (message: string): CodedError => new CodedError(message, 409, "CONFLICT");

export interface UserServiceDeps {
  clock: Clock;
  invitationTtlDays: number;
  /** Limita los intentos de contraseña de la transferencia (por usuario, no por IP: el servidor de SmartProp comparte IP). */
  limiter: RateLimiter;
}

/**
 * Gestion de usuarios del tenant (D10). TODO corre en la transaccion del request, ya bajo
 * `app.tenant_id`: el tenant sale del contexto (nunca del body ni de la URL) y un usuario de otro tenant
 * es invisible (404, nunca 403). Las acciones sensibles dejan `AuditLog` sin datos personales.
 */
export function createUserService({ clock, invitationTtlDays, limiter }: UserServiceDeps) {
  async function findInTenant(id: string): Promise<UserModel> {
    const user = await UserModel.findOne({ where: { id, tenantId: requireTenantId() } });
    if (!user) throw notFound();
    return user;
  }

  return {
    async list(): Promise<UserDto[]> {
      const users = await UserModel.findAll({
        where: { tenantId: requireTenantId() },
        order: [
          ["createdAt", "ASC"],
          ["id", "ASC"],
        ],
        limit: MAX_LISTED_USERS,
      });
      return users.map(toUserDto);
    },

    /**
     * Invita a un usuario (`admin` o `agent`; el titular es unico y solo se transfiere). Crea la
     * invitacion con un hash PROVISIONAL (nadie conoce el token) y encola el email con solo el id: el
     * token real lo genera el handler al enviar (`issueInvitationToken`, modulo auth), porque el outbox
     * no puede llevar el token ni el email.
     */
    async invite(actor: SessionLocals, input: InviteUserInput): Promise<InvitationDto> {
      const tenantId = requireTenantId();
      const now = clock.now();
      const emailNorm = input.email;

      if (await UserModel.findOne({ where: { tenantId, emailNorm }, attributes: ["id"] })) {
        throw conflict("Ya existe un usuario con ese email en esta inmobiliaria");
      }
      // Una sola invitacion vigente por email: las anteriores sin aceptar dejan de servir.
      await InvitationModel.update(
        { expiresAt: now },
        { where: { tenantId, emailNorm, acceptedAt: null, expiresAt: { [Op.gt]: now } } },
      );
      const invitation = await InvitationModel.create({
        tenantId,
        emailNorm,
        name: input.name,
        role: input.role,
        tokenHash: hashToken(generateOpaqueToken()),
        expiresAt: new Date(now.getTime() + invitationTtlDays * DAY_MS),
      });
      await enqueue(
        {
          type: "email",
          idempotencyKey: `invitation:${invitation.id}`,
          payload: { template: "user_invitation", invitationId: invitation.id },
        },
        clock,
      );
      await writeAudit({
        userId: actor.userId,
        entity: "Invitation",
        entityId: invitation.id,
        action: "user.invited",
        after: { role: invitation.role },
      });
      return {
        id: invitation.id,
        email: invitation.emailNorm,
        name: invitation.name,
        role: invitation.role,
        expiresAt: invitation.expiresAt.toISOString(),
      };
    },

    async update(actor: SessionLocals, id: string, input: UpdateUserInput): Promise<UserDto> {
      const user = await findInTenant(id);
      // El titular no se edita desde aca: su rol solo cambia con la transferencia de titularidad.
      if (user.role === "owner") throw conflict("El titular de la cuenta solo se puede transferir");
      const before = { role: user.role };
      if (input.role !== undefined) user.role = input.role;
      if (input.name !== undefined) user.name = input.name;
      await user.save();
      if (input.role !== undefined && input.role !== before.role) {
        await writeAudit({
          userId: actor.userId,
          entity: "User",
          entityId: user.id,
          action: "user.role_changed",
          before,
          after: { role: user.role },
        });
      }
      return toUserDto(user);
    },

    /** Desactiva y revoca TODAS sus sesiones: ni el refresh ni el access token vivo sirven mas. */
    async deactivate(actor: SessionLocals, id: string): Promise<UserDto> {
      const user = await findInTenant(id);
      if (user.role === "owner") throw conflict("El titular de la cuenta no se puede desactivar");
      if (user.id === actor.userId) throw conflict("No puede desactivarse a si mismo");
      const now = clock.now();
      if (user.isActive) {
        user.isActive = false;
        await user.save();
        await writeAudit({
          userId: actor.userId,
          entity: "User",
          entityId: user.id,
          action: "user.deactivated",
        });
      }
      await revokeAllSessions({ userId: user.id, tenantId: requireTenantId() }, now);
      return toUserDto(user);
    },

    /**
     * Transfiere la titularidad (solo el titular). Minimo seguro, porque el diseño no detalla el flujo:
     * el titular confirma con su contraseña, el destino debe ser un usuario ACTIVO del mismo tenant con
     * rol `admin` o `agent`, y los roles se intercambian en la misma transaccion (el titular pasa a
     * `admin`). Siempre queda exactamente un titular.
     */
    async transferOwnership(
      actor: SessionLocals,
      input: TransferOwnershipInput,
    ): Promise<{ owner: UserDto; previousOwner: UserDto }> {
      const tenantId = requireTenantId();
      const current = await UserModel.findOne({ where: { id: actor.userId, tenantId } });
      if (current?.role !== "owner") throw notFound();
      const attempt = await limiter.consume({
        scope: "tenant:transfer-ownership",
        value: current.id,
        limit: 5,
        windowMs: 15 * 60 * 1000,
      });
      if (!attempt.allowed) throw new RateLimitedError(attempt.retryAfter);
      if (!(await verifyPassword(input.password, current.passwordHash))) {
        throw validationError([{ field: "password", message: "La contraseña no es correcta" }]);
      }
      const target = await findInTenant(input.userId);
      if (target.id === current.id) throw conflict("Ya es el titular de la cuenta");
      if (!target.isActive || target.role === "owner") {
        throw conflict("El destino debe ser un usuario activo de la inmobiliaria");
      }
      const previousRole = target.role;
      target.role = "owner";
      current.role = "admin";
      await target.save();
      await current.save();
      await writeAudit({
        userId: current.id,
        entity: "User",
        entityId: target.id,
        action: "tenant.ownership_transferred",
        before: { ownerId: current.id, targetRole: previousRole },
        after: { ownerId: target.id },
      });
      return { owner: toUserDto(target), previousOwner: toUserDto(current) };
    },
  };
}

export type UserService = ReturnType<typeof createUserService>;
