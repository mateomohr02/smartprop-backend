import { Op } from "sequelize";
import { InvitationModel } from "../../db/models/invitation.model.js";
import { PasswordResetTokenModel } from "../../db/models/password-reset-token.model.js";
import { UserModel } from "../../db/models/user.model.js";
import { generateOpaqueToken, hashToken } from "../../shared/crypto/index.js";

/**
 * D29 · emision del token de los emails de invitacion y de recuperacion. Lo llama el WORKER al enviar el email (el outbox
 * solo lleva IDs) y el servicio de credenciales. Las dos funciones corren DENTRO de una transaccion con `app.tenant_id`
 * (`withTenantContext`): nunca consultan fuera de RLS ni usan las funciones `SECURITY DEFINER` de busqueda.
 *
 * Garantias: token de alta entropia; en la base queda SOLO su hash (SHA-256); vence a los `ttlMs` (con el reloj inyectado);
 * un solo uso (lo consume `credentials.service`); emitir uno nuevo deja sin efecto al anterior (reenviar invalida).
 * El valor en claro solo sale por el valor de retorno: nunca se registra ni se guarda.
 */

/** D29 · vigencia del enlace de invitacion y de recuperacion: 30 minutos. */
export const AUTH_LINK_TTL_MS = 30 * 60 * 1000;

export interface IssuedInvitation {
  token: string;
  expiresAt: Date;
  /** Datos para armar el texto del email; viven solo en memoria durante el envio. */
  recipient: { email: string; name: string; role: string };
}

export interface IssuedPasswordReset {
  token: string;
  expiresAt: Date;
  recipient: { email: string; name: string };
}

/**
 * Invitacion: reemplaza el hash por el del token nuevo (lo que invalida cualquier enlace anterior) y fija el vencimiento del
 * ENLACE (`tokenExpiresAt = now + ttlMs`, 30 min). El vencimiento de la INVITACION (`expiresAt`, `INVITATION_TTL_DAYS`) no se
 * toca: mientras siga vigente, cada envio o reintento emite un enlace nuevo. `null` si ya se uso, vencio o no es de este tenant.
 */
export async function issueInvitationTokenInContext(input: {
  tenantId: string;
  invitationId: string;
  now: Date;
  ttlMs: number;
}): Promise<IssuedInvitation | null> {
  const { tenantId, invitationId, now, ttlMs } = input;
  const invitation = await InvitationModel.findOne({
    where: { id: invitationId, tenantId, acceptedAt: null },
    lock: true,
  });
  if (!invitation || invitation.expiresAt.getTime() <= now.getTime()) return null;
  const token = generateOpaqueToken();
  invitation.tokenHash = hashToken(token);
  invitation.tokenExpiresAt = new Date(now.getTime() + ttlMs);
  await invitation.save();
  return {
    token,
    expiresAt: invitation.tokenExpiresAt,
    recipient: { email: invitation.emailNorm, name: invitation.name, role: invitation.role },
  };
}

/** Recuperacion: un solo enlace vigente por usuario. `null` si el usuario no esta activo en este tenant. */
export async function issuePasswordResetTokenInContext(input: {
  tenantId: string;
  userId: string;
  now: Date;
  ttlMs: number;
}): Promise<IssuedPasswordReset | null> {
  const { tenantId, userId, now, ttlMs } = input;
  // `FOR UPDATE` sobre el usuario: dos emisiones simultaneas se serializan aca, y la segunda ve (y anula) el token de la
  // primera. Sin el bloqueo, ambas anulaban "nada" y quedaban dos enlaces vigentes.
  const user = await UserModel.findOne({ where: { id: userId, tenantId }, lock: true });
  if (!user?.isActive) return null;
  await PasswordResetTokenModel.update(
    { usedAt: now },
    { where: { tenantId, userId, usedAt: null, expiresAt: { [Op.gt]: now } } },
  );
  const token = generateOpaqueToken();
  const expiresAt = new Date(now.getTime() + ttlMs);
  await PasswordResetTokenModel.create({
    tenantId,
    userId,
    tokenHash: hashToken(token),
    expiresAt,
  });
  return { token, expiresAt, recipient: { email: user.email, name: user.name } };
}
