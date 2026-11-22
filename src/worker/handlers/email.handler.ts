import { LeadEmailPayloadSchema } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { loadPublishedSiteConfig } from "../../db/repositories/email-theme.repository.js";
import { loadLeadEmailData } from "../../db/repositories/lead-email.repository.js";
import {
  EmailSendError,
  resolveEmailTheme,
  resolveSender,
  type EmailAddress,
  type EmailMessage,
  type EmailSender,
} from "../../integrations/email/index.js";
import { canonicalEmailKey } from "../../modules/leads/leads.canonical.js";
import {
  enqueue,
  OutboxPayloadSchema,
  type JobContext,
  type JobHandler,
} from "../../shared/outbox/index.js";
import { withTenantContext } from "../../shared/tenancy/index.js";
import { recipientIdempotencyKey } from "./admin-alert.handler.js";
import {
  buildLeadNewEmail,
  buildVisitorConfirmationEmail,
  cleanTitle,
  type BuiltEmail,
} from "./email-content.js";

/**
 * HANDLER DE `email` (M5-03, L03). Dos plantillas, ambas con SOLO ids en el outbox (`leadId`, `activityId`):
 *
 * 1. `lead_new`: aviso a la inmobiliaria en cada consulta. Destinatarios: el agente asignado (activo) o, sin
 *    asignar, el dueno y los administradores activos (D6). Un mensaje por destinatario.
 * 2. `lead_visitor_confirmation`: confirmacion al visitante (solo primer contacto del lead; la decision es de M5-02).
 *    Se omite, y el job termina `done`, si el contacto no tiene email (anonimizado) o si la inmobiliaria ya llego al
 *    tope de confirmaciones por hora (`LEAD_CONFIRMATION_PER_TENANT_PER_HOUR`): el aviso a la inmobiliaria no se topa.
 *
 * Flujo: el job corre FUERA de transaccion; el handler abre UNA transaccion corta con el `app.tenant_id` del job,
 * lee el lead, la consulta, el contacto, el remitente y los destinatarios (nunca del outbox), la cierra, y recien
 * entonces llama al proveedor (la llamada de red no retiene una conexion). El `tenantId` sale del job.
 *
 * Remitente (L03, RT-09): el dominio del tenant si esta verificado; si no, el dominio de respaldo de SmartProp con el
 * nombre de la inmobiliaria. Ver `resolveSender`.
 *
 * Idempotencia: cada envio lleva una clave derivada de la del job y del destinatario; el proveedor no duplica un envio
 * repetido (p. ej. si el proceso cae entre el envio y el cierre del job).
 *
 * Reintentos con backoff: los hace el runner. En el ULTIMO intento fallido se encola un `admin_alert`
 * (`event: "email.delivery_failed"`, solo ids) en una transaccion del tenant y se relanza el error: el job queda
 * `failed` (visible en `GET /admin/outbox?status=failed`) y el aviso llega al superadmin.
 *
 * Nada de lo que se registra o se guarda lleva el nombre, el mensaje, direcciones ni el cuerpo del email: solo ids.
 */
export interface EmailHandlerLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface EmailHandlerDeps {
  sequelize: Sequelize;
  sender: EmailSender;
  logger: EmailHandlerLogger;
  /** Intentos totales del runner (`WORKER_MAX_ATTEMPTS`): el ultimo intento fallido dispara el aviso. */
  maxAttempts: number;
  /** Direccion de SmartProp en un dominio verificado, para los tenants sin dominio verificado. */
  fallbackFromAddress: string;
  /** Tope de confirmaciones al visitante por tenant y por hora. */
  confirmationPerTenantPerHour: number;
  /** Tope de confirmaciones por destinatario (email canonico) y por dia, por tenant. Por defecto 3. */
  confirmationPerRecipientPerDay?: number;
  /** Origen publico de `apps/smartprop`: arma el boton "Ver consultas" del aviso. Sin el, el aviso no lleva boton. */
  appBaseUrl?: string;
  /** `CLOUDINARY_CLOUD_NAME`: arma la URL del logo del tenant en el encabezado. Sin el, el encabezado lleva solo el nombre. */
  logoCloudName?: string;
}

/** Pantalla de consultas del panel (basePath `/smartprop`). */
export const LEADS_PANEL_PATH = "/smartprop/panel/leads";

export const DEFAULT_CONFIRMATIONS_PER_RECIPIENT_PER_DAY = 3;

export class EmailJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailJobError";
  }
}

export function createEmailHandler(deps: EmailHandlerDeps): JobHandler {
  const { sequelize, sender, logger } = deps;

  /**
   * Envia por el remitente resuelto. Si el proveedor RECHAZA (4xx) un mensaje que sale del dominio del tenant (p. ej. el
   * dominio dejo de estar verificado), reintenta UNA vez en el mismo intento con el remitente de respaldo de SmartProp y
   * una clave de idempotencia distinta, para no perder el aviso (L03). Cualquier otro error se relanza (el runner
   * reintenta con backoff).
   */
  async function sendWithFallback(
    message: Omit<EmailMessage, "from">,
    from: EmailAddress,
    usedFallback: boolean,
    fallbackFrom: EmailAddress,
    jobId: string,
  ): Promise<void> {
    try {
      await sender.send({ ...message, from });
    } catch (error) {
      if (usedFallback || !(error instanceof EmailSendError) || error.code !== "rejected") {
        throw error;
      }
      logger.warn(
        { jobId },
        "el proveedor rechazo el remitente del tenant: se reintenta con el de respaldo",
      );
      await sender.send({
        ...message,
        from: fallbackFrom,
        idempotencyKey: recipientIdempotencyKey(message.idempotencyKey, "fallback"),
      });
    }
  }

  async function raiseAlert(
    job: JobContext,
    tenantId: string,
    leadId: string,
    template: string,
  ): Promise<void> {
    try {
      await withTenantContext(sequelize, tenantId, () =>
        enqueue(
          {
            type: "admin_alert",
            idempotencyKey: `email-failed:${job.id}`,
            payload: OutboxPayloadSchema.parse({
              leadId,
              template,
              event: "email.delivery_failed",
            }),
          },
          job.clock,
        ),
      );
    } catch {
      // El aviso es secundario: si falla, el job igual queda `failed` y se ve en el backoffice.
      logger.warn({ jobId: job.id }, "no se pudo encolar el aviso de email fallido");
    }
  }

  async function run(job: JobContext, tenantId: string): Promise<void> {
    const parsed = LeadEmailPayloadSchema.safeParse(job.payload);
    if (!parsed.success) throw new EmailJobError("payload de email invalido");
    const { template, leadId, activityId } = parsed.data;

    // El tema se lee en la MISMA transaccion del tenant (RLS + `tenantId` del contexto): el de otra inmobiliaria no aparece.
    const { data, siteConfig } = await withTenantContext(sequelize, tenantId, async () => ({
      data: await loadLeadEmailData(sequelize, {
        tenantId,
        leadId,
        activityId,
        withConfirmationRank: template === "lead_visitor_confirmation",
      }),
      siteConfig: await loadPublishedSiteConfig(tenantId),
    }));
    const sender_ = resolveSender(data.tenant, { fallbackFromAddress: deps.fallbackFromAddress });
    const brand = sender_.from.name;
    const theme = resolveEmailTheme({
      publishedConfig: siteConfig,
      tenantId,
      fallbackName: brand,
      cloudName: deps.logoCloudName,
    });
    const panelUrl = deps.appBaseUrl
      ? `${deps.appBaseUrl.replace(/\/+$/, "")}${LEADS_PANEL_PATH}`
      : undefined;
    const fallbackFrom = { address: deps.fallbackFromAddress, name: brand };
    const base = { jobId: job.id, template, usedFallback: sender_.usedFallback };

    if (template === "lead_new") {
      if (data.recipients.length === 0) throw new EmailJobError("sin destinatarios para el aviso");
      const built: BuiltEmail = buildLeadNewEmail({
        brand,
        visitorName: data.contact.name,
        visitorEmail: data.contact.emailNorm,
        visitorPhone: data.contact.phoneE164,
        listingTitle: data.lead.listingTitle ? cleanTitle(data.lead.listingTitle) : null,
        message: data.activity.body,
        theme,
        ...(panelUrl ? { panelUrl } : {}),
      });
      for (const recipient of data.recipients) {
        await sendWithFallback(
          {
            to: [recipient.email],
            subject: built.subject,
            text: built.text,
            html: built.html,
            idempotencyKey: recipientIdempotencyKey(job.idempotencyKey, recipient.id),
            signal: job.signal,
          },
          sender_.from,
          sender_.usedFallback,
          fallbackFrom,
          job.id,
        );
      }
      logger.info({ ...base, recipients: data.recipients.length }, "email de lead enviado");
      return;
    }

    // lead_visitor_confirmation
    if (data.contact.anonymizedAt !== null || data.contact.emailNorm === null) {
      logger.info({ ...base }, "confirmacion omitida: el contacto no tiene email");
      return;
    }
    if ((data.confirmationRank ?? 1) > deps.confirmationPerTenantPerHour) {
      logger.warn(
        { ...base, limit: deps.confirmationPerTenantPerHour },
        "confirmacion omitida: tope por hora de la inmobiliaria",
      );
      return;
    }
    // Tope por destinatario canonico (a+1@x.com y a@x.com cuentan igual) y por dia: limita el mail-bombing a un tercero
    // desde el dominio de SmartProp. La posicion sale de columnas con el reloj inyectado: igual en cada reintento.
    const canonical = canonicalEmailKey(data.contact.emailNorm);
    const sameRecipient = (data.confirmationDayEmails ?? []).filter(
      (email) => canonicalEmailKey(email) === canonical,
    ).length;
    const perRecipient =
      deps.confirmationPerRecipientPerDay ?? DEFAULT_CONFIRMATIONS_PER_RECIPIENT_PER_DAY;
    if (sameRecipient > perRecipient) {
      logger.warn(
        { ...base, limit: perRecipient },
        "confirmacion omitida: tope por destinatario y dia",
      );
      return;
    }
    const built = buildVisitorConfirmationEmail({
      brand,
      visitorName: data.contact.name,
      locale: data.lead.locale,
      theme,
    });
    await sendWithFallback(
      {
        to: [data.contact.emailNorm],
        ...(sender_.replyTo ? { replyTo: sender_.replyTo } : {}),
        subject: built.subject,
        text: built.text,
        html: built.html,
        idempotencyKey: recipientIdempotencyKey(job.idempotencyKey, data.contact.emailNorm),
        signal: job.signal,
      },
      sender_.from,
      sender_.usedFallback,
      fallbackFrom,
      job.id,
    );
    logger.info({ ...base }, "email de lead enviado");
  }

  return async (job) => {
    const tenantId = job.tenantId;
    if (tenantId === null) throw new EmailJobError("email exige un job de tenant");
    try {
      await run(job, tenantId);
    } catch (error) {
      if (job.attempt >= deps.maxAttempts) {
        const parsed = LeadEmailPayloadSchema.safeParse(job.payload);
        if (parsed.success) {
          await raiseAlert(job, tenantId, parsed.data.leadId, parsed.data.template);
        }
      }
      throw error;
    }
  };
}
