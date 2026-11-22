import { z } from "zod";
import type { Sequelize } from "sequelize";
import { TenantModel } from "../../db/models/tenant.model.js";
import { loadPublishedSiteConfig } from "../../db/repositories/email-theme.repository.js";
import { UserModel } from "../../db/models/user.model.js";
import { resolveEmailTheme, type EmailSender } from "../../integrations/email/index.js";
import {
  AUTH_LINK_TTL_MS,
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
  buildOwnershipTransferredEmail,
  buildPasswordChangedEmail,
  buildPasswordResetEmail,
  FORGOT_PASSWORD_PATH,
  RESET_PASSWORD_PATH,
  type BuiltAccountEmail,
} from "./auth-email-content.js";

/**
 * Payload de los emails de cuenta (D29). Estricto y SOLO IDs y etiquetas: ni email, ni nombre, ni token.
 * Tipo de job: `email` (el registro lo distingue por la forma del payload). Los dos ultimos son avisos sin enlace con el
 * mismo formato que ya encolan `resetPassword` y `transferOwnership`: lo ya encolado se procesa igual.
 */
export const AuthEmailPayloadSchema = z.discriminatedUnion("template", [
  z.strictObject({ template: z.literal("password_reset"), userId: z.uuid() }),
  z.strictObject({ template: z.literal("user_invitation"), invitationId: z.uuid() }),
  z.strictObject({ template: z.literal("password_changed"), userId: z.uuid() }),
  z.strictObject({
    template: z.literal("ownership_transferred"),
    kind: z.enum(["previous_owner", "new_owner"]),
    userId: z.uuid(),
  }),
]);
export type AuthEmailPayload = z.infer<typeof AuthEmailPayloadSchema>;

/** D29 · vigencia del enlace de invitacion y de recuperacion. */
export const AUTH_EMAIL_TOKEN_TTL_MS = AUTH_LINK_TTL_MS;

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
  /** Solo pruebas: vigencia del enlace. Por defecto 30 minutos (D29). */
  tokenTtlMs?: number;
  /** `CLOUDINARY_CLOUD_NAME`: arma la URL del logo del tenant en el encabezado. Sin el, solo el nombre. */
  logoCloudName?: string;
}

export class AuthEmailJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthEmailJobError";
  }
}

interface Prepared {
  to: string;
  email: BuiltAccountEmail;
  /** Los enlaces cambian en cada intento (token nuevo): su clave de idempotencia tambien. Los avisos usan la del job. */
  perAttempt: boolean;
}

/**
 * HANDLER de los emails de cuenta del job `email` (D29): `password_reset` (`userId`), `user_invitation` (`invitationId`) y los
 * avisos `password_changed` y `ownership_transferred` (sin enlace con token).
 *
 * El outbox solo trae el ID. AL ENVIAR, en una transaccion con el `app.tenant_id` del JOB (nunca del payload), el handler
 * genera el token, guarda solo su hash (reemplazando/anulando el anterior: reenviar invalida) y lee el nombre; cierra la
 * transaccion y recien entonces llama al proveedor (la red no retiene una conexion). El token en claro vive solo en memoria y
 * en el cuerpo del mensaje: no va a logs, outbox, AuditLog ni errores (los errores del proveedor no lo incluyen).
 *
 * Si el destinatario ya no corresponde (usuario inactivo, invitacion usada o vencida) el job termina `done` sin enviar.
 * Cada intento emite un enlace nuevo (30 min desde ese envio, mientras la invitacion siga vigente) y usa su propia clave de
 * idempotencia: un reintento no puede dejar un enlace que no coincide con el cuerpo que entrego el proveedor.
 *
 * Estado del tenant: con `purged` NO se envia (los datos ya se purgaron; el job termina `done`). Con `blocked`,
 * `site_suspended` o `canceled` SI se envia: D11 y D21.3 (H1) dejan entrar al panel y mostrar la pantalla de pago dentro de
 * `/panel`, asi que una invitacion o una recuperacion de contraseña se completa igual y el login despues muestra el
 * estado de la suscripcion; no mandarlas dejaria al equipo sin poder regularizar el pago.
 */
export function createAuthEmailHandler(deps: AuthEmailHandlerDeps): JobHandler {
  const { sequelize, sender, logger } = deps;
  const ttlMs = deps.tokenTtlMs ?? AUTH_EMAIL_TOKEN_TTL_MS;

  async function prepare(
    job: JobContext,
    tenantId: string,
    payload: AuthEmailPayload,
  ): Promise<Prepared | null> {
    const now = job.clock.now();
    const tenant = await TenantModel.findOne({
      where: { id: tenantId },
      attributes: ["id", "slug", "legalName", "status"],
    });
    if (!tenant) throw new AuthEmailJobError("tenant inexistente");
    if (tenant.status === "purged") return null;
    const tenantName = tenant.legalName ?? tenant.slug;
    // Tema de la inmobiliaria del usuario, leido en esta misma transaccion del tenant (RLS): nunca el de otra.
    const theme = resolveEmailTheme({
      publishedConfig: await loadPublishedSiteConfig(tenantId),
      tenantId,
      fallbackName: tenantName,
      cloudName: deps.logoCloudName,
    });

    switch (payload.template) {
      case "password_reset": {
        const issued = await issuePasswordResetTokenInContext({
          tenantId,
          userId: payload.userId,
          now,
          ttlMs,
        });
        if (!issued) return null;
        return {
          to: issued.recipient.email,
          perAttempt: true,
          email: buildPasswordResetEmail({
            name: issued.recipient.name,
            tenantName,
            link: buildAuthLink(deps.appBaseUrl, RESET_PASSWORD_PATH, issued.token),
            ttlMs,
            theme,
          }),
        };
      }
      case "user_invitation": {
        const issued = await issueInvitationTokenInContext({
          tenantId,
          invitationId: payload.invitationId,
          now,
          ttlMs,
        });
        if (!issued) return null;
        return {
          to: issued.recipient.email,
          perAttempt: true,
          email: buildInvitationEmail({
            name: issued.recipient.name,
            tenantName,
            role: issued.recipient.role,
            link: buildAuthLink(deps.appBaseUrl, ACCEPT_INVITATION_PATH, issued.token),
            ttlMs,
            theme,
          }),
        };
      }
      case "password_changed":
      case "ownership_transferred": {
        const user = await UserModel.findOne({
          where: { id: payload.userId, tenantId },
          attributes: ["id", "email", "name", "isActive"],
        });
        if (!user?.isActive) return null;
        return {
          to: user.email,
          perAttempt: false,
          email:
            payload.template === "password_changed"
              ? buildPasswordChangedEmail({
                  name: user.name,
                  tenantName,
                  recoverLink: buildAuthLink(deps.appBaseUrl, FORGOT_PASSWORD_PATH),
                  theme,
                })
              : buildOwnershipTransferredEmail({
                  kind: payload.kind,
                  name: user.name,
                  tenantName,
                  theme,
                }),
        };
      }
    }
  }

  return async (job: JobContext) => {
    const tenantId = job.tenantId;
    if (tenantId === null) throw new AuthEmailJobError("email de cuenta exige un job de tenant");
    const parsed = AuthEmailPayloadSchema.safeParse(job.payload);
    if (!parsed.success) throw new AuthEmailJobError("payload de email de cuenta invalido");
    const payload = parsed.data;

    const prepared = await withTenantContext(sequelize, tenantId, () =>
      prepare(job, tenantId, payload),
    );

    const base = { jobId: job.id, template: payload.template, attempt: job.attempt };
    if (!prepared) {
      logger.info(base, "email de cuenta omitido: ya no corresponde enviarlo");
      return;
    }
    await sender.send({
      from: { address: deps.fromAddress, name: "SmartProp" },
      to: [prepared.to],
      subject: prepared.email.subject,
      text: prepared.email.text,
      html: prepared.email.html,
      idempotencyKey: recipientIdempotencyKey(
        job.idempotencyKey,
        prepared.perAttempt ? `attempt-${String(job.attempt)}` : "notice",
      ),
      signal: job.signal,
    });
    logger.info(base, "email de cuenta enviado");
  };
}
