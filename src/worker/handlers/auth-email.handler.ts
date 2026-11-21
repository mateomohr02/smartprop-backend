import { z } from "zod";
import type { Sequelize } from "sequelize";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { EmailSender } from "../../integrations/email/index.js";
import {
  issueInvitationTokenInContext,
  issuePasswordResetTokenInContext,
} from "../../modules/auth/token-issuer.js";
import type { JobContext, JobHandler } from "../../shared/outbox/index.js";
import { withTenantContext } from "../../shared/tenancy/index.js";
import { recipientIdempotencyKey } from "./admin-alert.handler.js";
import {
  ACCEPT_INVITATION_PATH,
  buildAuthLink,
  buildInvitationEmail,
  buildPasswordResetEmail,
  RESET_PASSWORD_PATH,
} from "./auth-email-content.js";

/**
 * Payload de los emails de cuenta (D29). Estricto y SOLO IDs: ni email, ni nombre, ni token.
 * Tipo de job: `email` (el registro lo distingue por la forma del payload).
 */
export const AuthEmailPayloadSchema = z.discriminatedUnion("template", [
  z.strictObject({ template: z.literal("password_reset"), userId: z.uuid() }),
  z.strictObject({ template: z.literal("user_invitation"), invitationId: z.uuid() }),
]);
export type AuthEmailPayload = z.infer<typeof AuthEmailPayloadSchema>;

/** D29 · vigencia del enlace de invitacion y de recuperacion. */
export const AUTH_EMAIL_TOKEN_TTL_MS = 30 * 60 * 1000;

export interface AuthEmailLogger {
  info(obj: Record<string, unknown>, msg: string): void;
}

export interface AuthEmailHandlerDeps {
  sequelize: Sequelize;
  sender: EmailSender;
  logger: AuthEmailLogger;
  /** Remitente de SmartProp (dominio verificado): los emails de cuenta salen de `smartbusiness.ar`, no del tenant (RT-09). */
  fromAddress: string;
  /** Origen publico de `apps/smartprop` (`https://smartbusiness.ar`), sin ruta. Sale de la configuracion. */
  appBaseUrl: string;
  /** Solo pruebas: vigencia del token. Por defecto 30 minutos (D29). */
  tokenTtlMs?: number;
}

export class AuthEmailJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthEmailJobError";
  }
}

/**
 * HANDLER de los emails de cuenta del job `email` (D29): `password_reset` (`userId`) y `user_invitation` (`invitationId`).
 *
 * El outbox solo trae el ID. AL ENVIAR, en una transaccion con el `app.tenant_id` del JOB (nunca del payload), el handler
 * genera el token, guarda solo su hash (reemplazando/anulando el anterior: reenviar invalida) y lee el nombre; cierra la
 * transaccion y recien entonces llama al proveedor (la red no retiene una conexion). El token en claro vive solo en memoria y
 * en el cuerpo del mensaje: no va a logs, outbox, AuditLog ni errores (los errores del proveedor no lo incluyen).
 *
 * Si el destinatario ya no corresponde (usuario inactivo, invitacion usada o vencida) el job termina `done` sin enviar.
 * Cada intento emite un token nuevo y usa su propia clave de idempotencia: un reintento no puede dejar un enlace que no
 * coincide con el cuerpo que entrego el proveedor.
 */
export function createAuthEmailHandler(deps: AuthEmailHandlerDeps): JobHandler {
  const { sequelize, sender, logger } = deps;
  const ttlMs = deps.tokenTtlMs ?? AUTH_EMAIL_TOKEN_TTL_MS;

  return async (job: JobContext) => {
    const tenantId = job.tenantId;
    if (tenantId === null) throw new AuthEmailJobError("email de cuenta exige un job de tenant");
    const parsed = AuthEmailPayloadSchema.safeParse(job.payload);
    if (!parsed.success) throw new AuthEmailJobError("payload de email de cuenta invalido");
    const payload = parsed.data;
    const now = job.clock.now();

    const built = await withTenantContext(sequelize, tenantId, async () => {
      const tenant = await TenantModel.findOne({
        where: { id: tenantId },
        attributes: ["id", "slug", "legalName"],
      });
      if (!tenant) throw new AuthEmailJobError("tenant inexistente");
      const tenantName = tenant.legalName ?? tenant.slug;
      if (payload.template === "password_reset") {
        const issued = await issuePasswordResetTokenInContext({
          tenantId,
          userId: payload.userId,
          now,
          ttlMs,
        });
        if (!issued) return null;
        return {
          to: issued.recipient.email,
          email: buildPasswordResetEmail({
            name: issued.recipient.name,
            tenantName,
            link: buildAuthLink(deps.appBaseUrl, RESET_PASSWORD_PATH, issued.token),
            ttlMs,
          }),
        };
      }
      const issued = await issueInvitationTokenInContext({
        tenantId,
        invitationId: payload.invitationId,
        now,
        ttlMs,
      });
      if (!issued) return null;
      return {
        to: issued.recipient.email,
        email: buildInvitationEmail({
          name: issued.recipient.name,
          tenantName,
          role: issued.recipient.role,
          link: buildAuthLink(deps.appBaseUrl, ACCEPT_INVITATION_PATH, issued.token),
          ttlMs,
        }),
      };
    });

    const base = { jobId: job.id, template: payload.template, attempt: job.attempt };
    if (!built) {
      logger.info(base, "email de cuenta omitido: ya no corresponde enviarlo");
      return;
    }
    await sender.send({
      from: { address: deps.fromAddress, name: "SmartProp" },
      to: [built.to],
      subject: built.email.subject,
      text: built.email.text,
      idempotencyKey: recipientIdempotencyKey(job.idempotencyKey, `attempt-${String(job.attempt)}`),
      signal: job.signal,
    });
    logger.info(base, "email de cuenta enviado");
  };
}
