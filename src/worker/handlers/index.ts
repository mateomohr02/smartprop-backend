import type { Sequelize } from "sequelize";
import type { HandlerRegistry } from "../../shared/outbox/index.js";
import type { EmailSender } from "../../integrations/email/index.js";
import { createAdminAlertHandler, type AdminAlertLogger } from "./admin-alert.handler.js";
import { createEmailHandler } from "./email.handler.js";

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
  /** `ADMIN_ALERT_EMAIL` ya separado en direcciones. */
  adminAlertRecipients: readonly string[];
}

/** Registra los handlers de `email` (leads, L03) y `admin_alert` (D21.1) en el registro del worker. */
export function registerEmailHandlers(registry: HandlerRegistry, deps: EmailHandlersDeps): void {
  registry.register(
    "email",
    createEmailHandler({
      sequelize: deps.sequelize,
      sender: deps.sender,
      logger: deps.logger,
      maxAttempts: deps.maxAttempts,
      fallbackFromAddress: deps.fallbackFromAddress,
      confirmationPerTenantPerHour: deps.confirmationPerTenantPerHour,
      ...(deps.confirmationPerRecipientPerDay !== undefined
        ? { confirmationPerRecipientPerDay: deps.confirmationPerRecipientPerDay }
        : {}),
    }),
  );
  registry.register(
    "admin_alert",
    createAdminAlertHandler({
      sequelize: deps.sequelize,
      sender: deps.sender,
      logger: deps.logger,
      fromAddress: deps.fallbackFromAddress,
      recipients: deps.adminAlertRecipients,
    }),
  );
}
