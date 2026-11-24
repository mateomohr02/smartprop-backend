import type { Sequelize } from "sequelize";
import type { HandlerRegistry } from "../../shared/outbox/index.js";
import { runWithEmailJob, type EmailSender } from "../../integrations/email/index.js";
import { createAdminAlertHandler, type AdminAlertLogger } from "./admin-alert.handler.js";
import { BillingEmailPayloadSchema } from "@smartprop/shared";
import { createBillingEmailHandler } from "./billing-email.handler.js";
import { createExportHandler } from "./export.handler.js";
import type { ExportStorage } from "../../integrations/export-storage/index.js";
import { createEmailHandler } from "./email.handler.js";
import { AuthEmailPayloadSchema, createAuthEmailHandler } from "./auth-email.handler.js";

export interface EmailHandlersDeps {
  sequelize: Sequelize;
  sender: EmailSender;
  logger: AdminAlertLogger;
  /** Intentos totales del runner (`WORKER_MAX_ATTEMPTS`). */
  maxAttempts: number;
  /** Remitente de SmartProp (dominio verificado): respaldo de los leads y origen de las alertas. */
  fallbackFromAddress: string;
  /** Tope de confirmaciones al visitante por tenant y por hora. */
  confirmationPerTenantPerHour: number;
  /** Tope de confirmaciones por destinatario canonico y por dia (por defecto 3). */
  confirmationPerRecipientPerDay?: number;
  /** Origen publico de `apps/smartprop` (sin ruta): base de los enlaces de invitacion y recuperacion (D29). */
  appBaseUrl: string;
  /** Solo pruebas: vigencia del token de invitacion y recuperacion (por defecto 30 minutos, D29). */
  authTokenTtlMs?: number;
  /** `CLOUDINARY_CLOUD_NAME`: arma el logo de la inmobiliaria en el encabezado de sus emails. Sin el, solo el nombre. */
  logoCloudName?: string | undefined;
  /** `ADMIN_ALERT_EMAIL` ya separado en direcciones. */
  adminAlertRecipients: readonly string[];
  /** Almacen de las exportaciones a pedido (M8-04): real con Cloudinary, falso en memoria sin credenciales. */
  exportStorage?: ExportStorage | undefined;
}

/** Registra los handlers de `email` (leads L03, facturacion L11, cuenta D29) y `admin_alert` (D21.1) en el registro del worker. */
export function registerEmailHandlers(registry: HandlerRegistry, deps: EmailHandlersDeps): void {
  const leadEmail = createEmailHandler({
    sequelize: deps.sequelize,
    sender: deps.sender,
    logger: deps.logger,
    maxAttempts: deps.maxAttempts,
    fallbackFromAddress: deps.fallbackFromAddress,
    confirmationPerTenantPerHour: deps.confirmationPerTenantPerHour,
    appBaseUrl: deps.appBaseUrl,
    ...(deps.logoCloudName ? { logoCloudName: deps.logoCloudName } : {}),
    ...(deps.confirmationPerRecipientPerDay !== undefined
      ? { confirmationPerRecipientPerDay: deps.confirmationPerRecipientPerDay }
      : {}),
  });
  // M8-04: el job `email` lleva tambien los avisos de facturacion (L11); se distinguen por la forma del payload.
  const billingEmail = createBillingEmailHandler({
    sequelize: deps.sequelize,
    sender: deps.sender,
    logger: deps.logger,
    fromAddress: deps.fallbackFromAddress,
    appBaseUrl: deps.appBaseUrl,
    ...(deps.logoCloudName ? { logoCloudName: deps.logoCloudName } : {}),
  });
  // D29: invitacion de usuario y recuperacion de contrasena. El token lo genera el handler al enviar.
  const authEmail = createAuthEmailHandler({
    sequelize: deps.sequelize,
    sender: deps.sender,
    logger: deps.logger,
    fromAddress: deps.fallbackFromAddress,
    appBaseUrl: deps.appBaseUrl,
    ...(deps.authTokenTtlMs !== undefined ? { tokenTtlMs: deps.authTokenTtlMs } : {}),
    ...(deps.logoCloudName ? { logoCloudName: deps.logoCloudName } : {}),
  });
  const adminAlert = createAdminAlertHandler({
    sequelize: deps.sequelize,
    sender: deps.sender,
    logger: deps.logger,
    fromAddress: deps.fallbackFromAddress,
    recipients: deps.adminAlertRecipients,
  });
  registry.register("email", (job) =>
    runWithEmailJob({ jobId: job.id, type: job.type }, () => {
      if (AuthEmailPayloadSchema.safeParse(job.payload).success) return authEmail(job);
      return BillingEmailPayloadSchema.safeParse(job.payload).success
        ? billingEmail(job)
        : leadEmail(job);
    }),
  );
  if (deps.exportStorage) {
    registry.register(
      "export",
      createExportHandler({
        sequelize: deps.sequelize,
        storage: deps.exportStorage,
        logger: deps.logger,
        maxAttempts: deps.maxAttempts,
      }),
    );
  }
  registry.register("admin_alert", (job) =>
    runWithEmailJob({ jobId: job.id, type: job.type }, () => adminAlert(job)),
  );
}
