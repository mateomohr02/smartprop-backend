import { BillingEmailPayloadSchema } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { createBillingEmailRepository } from "../../db/repositories/billing-email.repository.js";
import type { EmailSender } from "../../integrations/email/index.js";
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
}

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

    const data = await withTenantContext(sequelize, tenantId, () =>
      repository.load({
        tenantId,
        ...(payload.template === "export_ready" ? { exportId: payload.exportId } : {}),
      }),
    );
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
    });
    for (const recipient of data.recipients) {
      await sender.send({
        from: { address: deps.fromAddress, name: "SmartProp" },
        to: [recipient.email],
        subject: built.subject,
        text: built.text,
        idempotencyKey: recipientIdempotencyKey(job.idempotencyKey, recipient.id),
        signal: job.signal,
      });
    }
    logger.info({ ...base, recipients: data.recipients.length }, "aviso de facturacion enviado");
  };
}
