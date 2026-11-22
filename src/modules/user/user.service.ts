import type {
  InvitationDto,
  InviteUserInput,
  PanelSessionDto,
  TransferOwnershipInput,
  UpdateUserInput,
  UserDto,
  UserLookupDto,
} from "@smartprop/shared";
import { randomUUID } from "node:crypto";
import { Op } from "sequelize";
import { InvitationModel } from "../../db/models/invitation.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { UserModel } from "../../db/models/user.model.js";
import type { Clock } from "../../shared/clock/index.js";
import { generateOpaqueToken, hashToken, verifyPassword } from "../../shared/crypto/index.js";
import { CodedError, notFound, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { enqueue } from "../../shared/outbox/index.js";
import { RateLimitedError, type RateLimiter } from "../../shared/ratelimit/index.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import { writeAudit } from "../auth/audit.js";
import { SCOPES } from "../auth/auth.config.js";
import { revokeAllSessions } from "../auth/session.repository.js";
import { toUserDto } from "../auth/session.mapper.js";
import { AUTH_LINK_TTL_MS, issueInvitationTokenInContext } from "../auth/token-issuer.js";

const DAY_MS = 86_400_000;
/** Tope defensivo del listado (las inmobiliarias de este segmento tienen pocos usuarios). */
const MAX_LISTED_USERS = 500;

/** Tope del `lookup` (reasignar un lead): las inmobiliarias de este segmento tienen pocos usuarios. */
export const MAX_LOOKUP_USERS = 200;

const conflict = (message: string): CodedError => new CodedError(message, 409, "CONFLICT");

/** Limites de invitaciones (M7). */
export interface InvitationLimits {
  /** Invitaciones por hora por inmobiliaria. */
  perTenantPerHour: number;
  /** Invitaciones por hora por usuario que invita. */
  perUserPerHour: number;
  /** Invitaciones pendientes (sin aceptar ni vencer) por inmobiliaria. */
  maxPending: number;
}

export const DEFAULT_INVITATION_LIMITS: InvitationLimits = {
  perTenantPerHour: 30,
  perUserPerHour: 15,
  maxPending: 50,
};

const HOUR_MS = 3_600_000;

export interface UserServiceDeps {
  clock: Clock;
  invitationTtlDays: number;
  /** Limita los intentos de contraseña de la transferencia (por usuario, no por IP: el servidor de SmartProp comparte IP). */
  limiter: RateLimiter;
  invitationLimits?: InvitationLimits;
}

/**
 * Gestion de usuarios del tenant (D10). TODO corre en la transaccion del request, ya bajo
 * `app.tenant_id`: el tenant sale del contexto (nunca del body ni de la URL) y un usuario de otro tenant
 * es invisible (404, nunca 403). Las acciones sensibles dejan `AuditLog` sin datos personales.
 */
export function createUserService({
  clock,
  invitationTtlDays,
  limiter,
  invitationLimits: limits = DEFAULT_INVITATION_LIMITS,
}: UserServiceDeps) {
  async function findInTenant(id: string): Promise<UserModel> {
    const user = await UserModel.findOne({ where: { id, tenantId: requireTenantId() } });
    if (!user) throw notFound();
    return user;
  }

  const toInvitationDto = (invitation: InvitationModel): InvitationDto => ({
    id: invitation.id,
    email: invitation.emailNorm,
    name: invitation.name,
    role: invitation.role,
    status: "pending",
    expiresAt: invitation.expiresAt.toISOString(),
  });

  return {
    /**
     * `GET /session` (panel): lo minimo para operar la UI. Todo sale de la sesion verificada y del tenant del contexto
     * (nunca del request): ids, rol y zona horaria; sin email ni nombre. El panel no admite al superadmin, asi que la
     * sesion siempre tiene tenant.
     */
    async panelSession(session: SessionLocals): Promise<PanelSessionDto> {
      const tenantId = requireTenantId();
      const tenant = await TenantModel.findOne({
        where: { id: tenantId },
        attributes: ["id", "timezone"],
      });
      if (!tenant) throw notFound();
      return {
        userId: session.userId,
        role: session.role,
        tenantId,
        tenant: { timezone: tenant.timezone },
      };
    },

    /**
     * `GET /users/lookup`: usuarios ACTIVOS del tenant con solo `id` y `name` (sin email, rol ni estado), para reasignar
     * leads y elegir agente. Lo leen los tres roles; `GET /users` (con email y rol) sigue siendo de gestion. Orden estable
     * (nombre, id) y tope `MAX_LOOKUP_USERS`.
     */
    async lookup(): Promise<UserLookupDto[]> {
      const users = await UserModel.findAll({
        where: { tenantId: requireTenantId(), isActive: true },
        attributes: ["id", "name"],
        order: [
          ["name", "ASC"],
          ["id", "ASC"],
        ],
        limit: MAX_LOOKUP_USERS,
      });
      return users.map((user) => ({ id: user.id, name: user.name }));
    },

    /**
     * D21.4 · invitaciones PENDIENTES del tenant (sin aceptar ni vencer; las reemplazadas por una nueva al
     * reinvitar ya vencieron). El panel las muestra como "pendientes". Nunca el token ni su hash.
     */
    async listInvitations(): Promise<InvitationDto[]> {
      const invitations = await InvitationModel.findAll({
        where: {
          tenantId: requireTenantId(),
          acceptedAt: null,
          expiresAt: { [Op.gt]: clock.now() },
        },
        order: [
          ["createdAt", "ASC"],
          ["id", "ASC"],
        ],
        limit: MAX_LISTED_USERS,
      });
      return invitations.map(toInvitationDto);
    },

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

      // M7 · limite por inmobiliaria y por usuario que invita (cada invitacion manda un email desde el
      // dominio del tenant). El conteo corre antes que cualquier consulta de datos.
      for (const [scope, value, limit] of [
        [SCOPES.inviteTenant, tenantId, limits.perTenantPerHour],
        [SCOPES.inviteUser, actor.userId, limits.perUserPerHour],
      ] as const) {
        const attempt = await limiter.consume({ scope, value, limit, windowMs: HOUR_MS });
        if (!attempt.allowed) throw new RateLimitedError(attempt.retryAfter);
      }

      if (await UserModel.findOne({ where: { tenantId, emailNorm }, attributes: ["id"] })) {
        throw conflict("Ya existe un usuario con ese email en esta inmobiliaria");
      }
      // Una sola invitacion vigente por email: las anteriores sin aceptar dejan de servir.
      await InvitationModel.update(
        { expiresAt: now },
        { where: { tenantId, emailNorm, acceptedAt: null, expiresAt: { [Op.gt]: now } } },
      );
      // M7 · tope de invitaciones pendientes por inmobiliaria (sin aceptar ni vencer).
      const pending = await InvitationModel.count({
        where: { tenantId, acceptedAt: null, expiresAt: { [Op.gt]: now } },
      });
      if (pending >= limits.maxPending) {
        throw conflict("Hay demasiadas invitaciones pendientes. Espere a que se acepten o venzan.");
      }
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
      return toInvitationDto(invitation);
    },

    /**
     * D29 · reenvia el email de una invitacion PENDIENTE. Mismo limite de envios que invitar (por inmobiliaria y por
     * usuario), antes de cualquier consulta. La fila se lee con `FOR UPDATE`: dos reenvios simultaneos se serializan.
     * 404: de otro tenant o inexistente (indistinguibles). 409 `INVITATION_ALREADY_ACCEPTED` / `INVITATION_EXPIRED`
     * (`expiresAt` de la invitacion, que NO cambia: solo cambia el enlace). El enlace anterior deja de servir YA (se rota el
     * hash en esta transaccion); el token nuevo lo genera el worker al enviar (el outbox solo lleva el id) y vence a los 30 min.
     */
    async resendInvitation(actor: SessionLocals, invitationId: string): Promise<InvitationDto> {
      const tenantId = requireTenantId();
      const now = clock.now();
      for (const [scope, value, limit] of [
        [SCOPES.inviteTenant, tenantId, limits.perTenantPerHour],
        [SCOPES.inviteUser, actor.userId, limits.perUserPerHour],
      ] as const) {
        const attempt = await limiter.consume({ scope, value, limit, windowMs: HOUR_MS });
        if (!attempt.allowed) throw new RateLimitedError(attempt.retryAfter);
      }

      const invitation = await InvitationModel.findOne({
        where: { id: invitationId, tenantId },
        lock: true,
      });
      if (!invitation) throw notFound();
      if (invitation.acceptedAt !== null) {
        throw new CodedError("La invitacion ya fue aceptada", 409, "INVITATION_ALREADY_ACCEPTED");
      }
      if (invitation.expiresAt.getTime() <= now.getTime()) {
        throw new CodedError("La invitacion vencio", 409, "INVITATION_EXPIRED");
      }
      // Invalida el enlace anterior ahora (hash nuevo + vencimiento del enlace a 30 min). El valor en claro se descarta:
      // nadie lo conoce; el que llega por email lo emite el worker al enviar y reemplaza a este.
      const issued = await issueInvitationTokenInContext({
        tenantId,
        invitationId: invitation.id,
        now,
        ttlMs: AUTH_LINK_TTL_MS,
      });
      if (!issued) throw notFound();
      await enqueue(
        {
          type: "email",
          // Un reenvio es un envio nuevo: clave propia (con el reloj congelado de las pruebas dos reenvios chocarian).
          idempotencyKey: `invitation-resend:${invitation.id}:${randomUUID()}`,
          payload: { template: "user_invitation", invitationId: invitation.id },
        },
        clock,
      );
      await writeAudit({
        userId: actor.userId,
        entity: "Invitation",
        entityId: invitation.id,
        action: "user.invitation_resent",
      });
      return toInvitationDto(invitation);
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
      const now = clock.now();
      const asked = await UserModel.findOne({ where: { id: actor.userId, tenantId } });
      if (asked?.role !== "owner") throw notFound();
      const attempt = await limiter.consume({
        scope: "tenant:transfer-ownership",
        value: asked.id,
        limit: 5,
        windowMs: 15 * 60 * 1000,
      });
      if (!attempt.allowed) throw new RateLimitedError(attempt.retryAfter);
      // La contraseña (bcrypt, lento) se verifica ANTES de tomar el bloqueo de fila.
      if (!(await verifyPassword(input.password, asked.passwordHash))) {
        throw validationError([{ field: "password", message: "La contraseña no es correcta" }]);
      }

      // M3 · el titular actual se lee con `FOR UPDATE`: dos transferencias simultaneas se serializan aca y
      // la segunda ve el rol ya cambiado. (Aunque este chequeo fallara, el indice unico parcial
      // `User_tenantId_owner_key` impide que queden dos titulares.)
      const current = await UserModel.findOne({
        where: { id: asked.id, tenantId },
        lock: true,
      });
      if (current?.role !== "owner") throw conflict("La titularidad de la cuenta ya cambio");
      const target = await UserModel.findOne({
        where: { id: input.userId, tenantId },
        lock: true,
      });
      if (!target) throw notFound();
      if (target.id === current.id) throw conflict("Ya es el titular de la cuenta");
      if (!target.isActive || target.role === "owner") {
        throw conflict("El destino debe ser un usuario activo de la inmobiliaria");
      }
      const previousRole = target.role;
      // Primero se degrada al actual y despues se promueve al destino: en ningun instante hay dos titulares.
      current.role = "admin";
      await current.save();
      target.role = "owner";
      await target.save();
      // El titular anterior pierde sus sesiones (debe volver a iniciar sesion con su rol nuevo).
      await revokeAllSessions({ userId: current.id, tenantId }, now);
      await writeAudit({
        userId: current.id,
        entity: "User",
        entityId: target.id,
        action: "tenant.ownership_transferred",
        before: { ownerId: current.id, targetRole: previousRole },
        after: { ownerId: target.id },
      });
      // B11 · aviso a ambas partes por outbox (solo IDs; el email lo arma el handler al enviar).
      for (const [party, userId] of [
        ["previous_owner", current.id],
        ["new_owner", target.id],
      ] as const) {
        await enqueue(
          {
            type: "email",
            idempotencyKey: `ownership-transferred:${current.id}:${target.id}:${now.getTime()}:${party}`,
            payload: { template: "ownership_transferred", kind: party, userId },
          },
          clock,
        );
      }
      return { owner: toUserDto(target), previousOwner: toUserDto(current) };
    },
  };
}

export type UserService = ReturnType<typeof createUserService>;
