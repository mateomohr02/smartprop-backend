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
 * Invitacion: reemplaza el hash provisional por el del token nuevo (lo que invalida cualquier token anterior) y acota el
 * vencimiento a `now + ttlMs` (nunca lo extiende). `null` si la invitacion ya se uso, vencio o no es de este tenant.
 */
export async function issueInvitationTokenInContext(input: {
  tenantId: string;
  invitationId: string;
  now: Date;
  /** Sin valor, el vencimiento de la invitacion no cambia. */
  ttlMs?: number;
}): Promise<IssuedInvitation | null> {
  const { tenantId, invitationId, now, ttlMs } = input;
  const invitation = await InvitationModel.findOne({
    where: { id: invitationId, tenantId, acceptedAt: null },
    lock: true,
  });
  if (!invitation || invitation.expiresAt.getTime() <= now.getTime()) return null;
  const token = generateOpaqueToken();
  invitation.tokenHash = hashToken(token);
  if (ttlMs !== undefined) {
    const limit = now.getTime() + ttlMs;
    if (invitation.expiresAt.getTime() > limit) invitation.expiresAt = new Date(limit);
  }
  await invitation.save();
  return {
    token,
    expiresAt: invitation.expiresAt,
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
  const user = await UserModel.findOne({ where: { id: userId, tenantId } });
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
