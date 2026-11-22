import { BillingEmailPayloadSchema } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { createBillingEmailRepository } from "../../db/repositories/billing-email.repository.js";
import { loadPublishedSiteConfig } from "../../db/repositories/email-theme.repository.js";
import { resolveEmailTheme, type EmailSender } from "../../integrations/email/index.js";
import type { JobContext, JobHandler } from "../../shared/outbox/index.js";
import { withTenantContext } from "../../shared/tenancy/index.js";
import { recipientIdempotencyKey } from "./admin-alert.handler.js";
import { buildBillingEmail, isNoticeCurrent } from "./billing-email-content.js";

export interface BillingEmailLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface BillingEmailHandlerDeps {
  sequelize: Sequelize;
  sender: EmailSender;
  logger: BillingEmailLogger;
  /** Remitente de SmartProp (dominio verificado): los avisos de facturacion salen de `smartbusiness.ar`, no del tenant. */
  fromAddress: string;
  /** Origen publico de `apps/smartprop`: arma el boton a la pantalla de suscripcion. Sin el, el aviso no lleva boton. */
  appBaseUrl?: string;
  /** `CLOUDINARY_CLOUD_NAME`: arma la URL del logo del tenant en el encabezado. Sin el, solo el nombre. */
  logoCloudName?: string;
}

/** Pantalla de suscripcion del panel (basePath `/smartprop`). */
export const SUBSCRIPTION_PANEL_PATH = "/smartprop/panel/suscripcion";

export class BillingEmailJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BillingEmailJobError";
  }
}

/**
 * HANDLER de los avisos de facturacion del job `email` (M8-04, L11, D15 punto 1). El payload trae SOLO ids y la plantilla
 * (`BillingEmailPayloadSchema`, estricto): el estado, el periodo y los destinatarios (dueño y admins activos) se leen al
 * ejecutar, en el contexto del tenant del job. Un mensaje por destinatario, con la clave de idempotencia del job + el id del
 * destinatario. Si el aviso ya no corresponde al estado actual (p. ej. el tenant pago antes de que corra el job) se omite.
 * Ni el email, ni el nombre, ni el contenido van a los logs: solo ids y conteos.
 */
export function createBillingEmailHandler(deps: BillingEmailHandlerDeps): JobHandler {
  const { sequelize, sender, logger } = deps;
  const repository = createBillingEmailRepository(sequelize);

  return async (job: JobContext) => {
    const tenantId = job.tenantId;
    if (tenantId === null)
      throw new BillingEmailJobError("email de facturacion exige un job de tenant");
    const parsed = BillingEmailPayloadSchema.safeParse(job.payload);
    if (!parsed.success) throw new BillingEmailJobError("payload de email de facturacion invalido");
    const payload = parsed.data;

    // El tema se lee en la misma transaccion del tenant (RLS): el de otra inmobiliaria no aparece.
    const { data, siteConfig } = await withTenantContext(sequelize, tenantId, async () => ({
      data: await repository.load({
        tenantId,
        ...(payload.template === "export_ready" ? { exportId: payload.exportId } : {}),
      }),
      siteConfig: await loadPublishedSiteConfig(tenantId),
    }));
    const base = { jobId: job.id, template: payload.template };
    if (payload.template === "export_ready" && data.exportStatus !== "ready") {
      logger.info({ ...base }, "aviso omitido: la exportacion ya no esta lista");
      return;
    }
    if (!isNoticeCurrent(payload.template, data.tenant.status)) {
      logger.info({ ...base }, "aviso omitido: ya no corresponde al estado actual");
      return;
    }
    if (data.recipients.length === 0)
      throw new BillingEmailJobError("sin destinatarios para el aviso");

    const built = buildBillingEmail({
      template: payload.template,
      legalName: data.tenant.legalName,
      currentPeriodEnd: data.currentPeriodEnd,
      theme: resolveEmailTheme({
        publishedConfig: siteConfig,
        tenantId,
        fallbackName: data.tenant.legalName ?? "SmartProp",
        cloudName: deps.logoCloudName,
      }),
      ...(deps.appBaseUrl
        ? { panelUrl: `${deps.appBaseUrl.replace(/\/+$/, "")}${SUBSCRIPTION_PANEL_PATH}` }
        : {}),
    });
    for (const recipient of data.recipients) {
      await sender.send({
        from: { address: deps.fromAddress, name: "SmartProp" },
        to: [recipient.email],
        subject: built.subject,
        text: built.text,
        html: built.html,
        idempotencyKey: recipientIdempotencyKey(job.idempotencyKey, recipient.id),
        signal: job.signal,
      });
    }
    logger.info({ ...base, recipients: data.recipients.length }, "aviso de facturacion enviado");
  };
}
