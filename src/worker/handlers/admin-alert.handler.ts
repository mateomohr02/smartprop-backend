import { CommercialInquiryAlertPayloadSchema } from "@smartprop/shared";
import { createHash } from "node:crypto";
import type { Sequelize } from "sequelize";
import { z } from "zod";
import { loadTenantSlug } from "../../db/repositories/lead-email.repository.js";
import type { EmailSender } from "../../integrations/email/index.js";
import {
  OutboxPayloadSchema,
  type JobContext,
  type JobHandler,
} from "../../shared/outbox/index.js";
import { withTenantContext } from "../../shared/tenancy/index.js";
import { CommercialInquiryModel } from "../../db/models/commercial-inquiry.model.js";
import { withSystemContext } from "../../shared/tenancy/index.js";
import {
  buildAdminAlertEmail,
  buildCommercialInquiryEmail,
  type AdminAlertEmailInput,
  type BuiltEmail,
} from "./email-content.js";

/**
 * HANDLER DE `admin_alert` (M5-03; cierra D21.1). Envia un email (texto plano y HTML azul SmartProp) al equipo de SmartProp
 * (`ADMIN_ALERT_EMAIL`, una o mas direcciones, SIEMPRE desde el dominio de respaldo de SmartProp). Nunca lee un `User`
 * (decision 2A del coordinador): el destinatario sale del entorno. El contenido lleva solo ids, etiquetas tecnicas y el
 * `slug` del tenant: ningun dato personal.
 *
 * Los avisos viajan como `admin_alert`; se distinguen por la forma del payload y deben coincidir con el tenant del job
 * (el tenant sale de la columna `tenantId`, nunca del payload):
 * - alta de un barrio (M2-04):    `{ neighborhoodId, event: "neighborhood.pending_review" }`, job del tenant creador.
 * - revalidacion agotada (M3-05):  `{ propertyId, event: "revalidation.failed" }`, job del tenant del inmueble; para una
 *   nota del blog (M7-02): `{ postId, event: "revalidation.failed" }`.
 * - email agotado (M5-03):         `{ leadId, template, event: "email.delivery_failed" }`, job del tenant del lead.
 * - exportacion de datos (D25):   `{ exportId, event: "export.requested" | "export.downloaded" }`, job del tenant exportado.
 * - 2FA bloqueado (M1-10, D21.1):  `{ template: "superadmin_2fa_locked", userId, kind }`, job global (`tenantId` NULO).
 * Cualquier otra forma, una clave que sugiera datos personales o un tenant que no corresponde se rechaza: el job falla
 * en vez de descartarse en silencio.
 *
 * Reintentos: los hace el runner (backoff). Si el ultimo intento de un `admin_alert` falla, el job queda `failed`
 * (visible en `GET /admin/outbox?status=failed`); no se encola otra alerta (no hay alertas de alertas).
 */
const NeighborhoodPendingAlert = z.strictObject({
  neighborhoodId: z.uuid(),
  event: z.literal("neighborhood.pending_review"),
});

/**
 * M3-05 (L08): la revalidacion del sitio agoto sus reintentos. Job del tenant del inmueble (`propertyId`) o, desde M7-02, de
 * la nota del blog (`postId`); solo su id.
 */
const RevalidationFailedAlert = z.union([
  z.strictObject({ propertyId: z.uuid(), event: z.literal("revalidation.failed") }),
  z.strictObject({ postId: z.uuid(), event: z.literal("revalidation.failed") }),
]);

/** M5-03 (L03): un email de lead agoto sus reintentos. Job del tenant del lead; solo ids y la etiqueta de plantilla. */
const EmailDeliveryFailedAlert = z.strictObject({
  leadId: z.uuid(),
  template: z.enum(["lead_new", "lead_visitor_confirmation"]),
  event: z.literal("email.delivery_failed"),
});

/**
 * D25 (M8-04): el superadmin solicito o descargo la exportacion de datos de un tenant. Job del tenant exportado; solo el id del
 * pedido y la etiqueta del evento (el slug del tenant lo agrega el handler).
 */
const DataExportAlert = z.strictObject({
  exportId: z.uuid(),
  event: z.enum(["export.requested", "export.downloaded"]),
});

const SuperadminTwoFactorLockedAlert = z.strictObject({
  template: z.literal("superadmin_2fa_locked"),
  userId: z.uuid(),
  kind: z.enum(["lock_first", "lock_repeat"]),
});

export class AdminAlertPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminAlertPayloadError";
  }
}

export type AdminAlertKind = AdminAlertEmailInput["alert"];

export interface AdminAlertInfo {
  alert: AdminAlertKind;
  /** Solo identificadores y etiquetas tecnicas (nunca datos personales). */
  ids: Record<string, string>;
}

/**
 * Clasifica el payload de un `admin_alert` y lo cruza con el tenant del job. Lanza `AdminAlertPayloadError`
 * (con un mensaje que nombra la clave y nunca el valor) si no es ninguna de las formas conocidas o si el
 * tenant no corresponde.
 */
export function describeAdminAlert(
  payload: Readonly<Record<string, unknown>>,
  tenantId: string | null,
): AdminAlertInfo {
  // Primero la lista blanca general del outbox (rechaza claves con pinta de dato personal por su nombre).
  const general = OutboxPayloadSchema.safeParse(payload);
  if (!general.success) {
    const issue = general.error.issues[0];
    throw new AdminAlertPayloadError(
      `payload de admin_alert invalido${issue?.path.length ? ` (${issue.path.join(".")})` : ""}`,
    );
  }
  const neighborhood = NeighborhoodPendingAlert.safeParse(payload);
  if (neighborhood.success) {
    if (tenantId === null) {
      throw new AdminAlertPayloadError(
        "neighborhood.pending_review exige un job de tenant (tenantId no nulo)",
      );
    }
    return {
      alert: "neighborhood.pending_review",
      ids: { neighborhoodId: neighborhood.data.neighborhoodId },
    };
  }
  const revalidation = RevalidationFailedAlert.safeParse(payload);
  if (revalidation.success) {
    if (tenantId === null) {
      throw new AdminAlertPayloadError(
        "revalidation.failed exige un job de tenant (tenantId no nulo)",
      );
    }
    return {
      alert: "revalidation.failed",
      ids:
        "postId" in revalidation.data
          ? { postId: revalidation.data.postId }
          : { propertyId: revalidation.data.propertyId },
    };
  }
  const emailFailed = EmailDeliveryFailedAlert.safeParse(payload);
  if (emailFailed.success) {
    if (tenantId === null) {
      throw new AdminAlertPayloadError(
        "email.delivery_failed exige un job de tenant (tenantId no nulo)",
      );
    }
    return {
      alert: "email.delivery_failed",
      ids: { leadId: emailFailed.data.leadId, template: emailFailed.data.template },
    };
  }
  const dataExport = DataExportAlert.safeParse(payload);
  if (dataExport.success) {
    if (tenantId === null) {
      throw new AdminAlertPayloadError(
        "export.requested y export.downloaded exigen un job de tenant (tenantId no nulo)",
      );
    }
    return { alert: dataExport.data.event, ids: { exportId: dataExport.data.exportId } };
  }
  const locked = SuperadminTwoFactorLockedAlert.safeParse(payload);
  if (locked.success) {
    if (tenantId !== null) {
      throw new AdminAlertPayloadError("superadmin_2fa_locked exige un job global (tenantId nulo)");
    }
    return {
      alert: "superadmin_2fa_locked",
      ids: { userId: locked.data.userId, kind: locked.data.kind },
    };
  }
  const commercial = CommercialInquiryAlertPayloadSchema.safeParse(payload);
  if (commercial.success) {
    if (tenantId !== null) {
      throw new AdminAlertPayloadError(
        "commercial_inquiry_new exige un job global (tenantId nulo): la tabla no tiene tenant",
      );
    }
    return { alert: "commercial_inquiry.new", ids: { inquiryId: commercial.data.inquiryId } };
  }
  throw new AdminAlertPayloadError(
    "admin_alert desconocido: no coincide con ningun aviso conocido",
  );
}

/** Lo unico que el handler necesita del logger (compatible con `pino`). */
export interface AdminAlertLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface AdminAlertHandlerDeps {
  sequelize: Sequelize;
  sender: EmailSender;
  logger: AdminAlertLogger;
  /** Direccion de SmartProp en un dominio verificado (`EMAIL_FALLBACK_FROM_ADDRESS`). */
  fromAddress: string;
  /** `ADMIN_ALERT_EMAIL`: obligatoria en produccion. Vacia (solo desarrollo): se registra un aviso y no se envia nada. */
  recipients: readonly string[];
}

/** Clave de idempotencia por destinatario (`Idempotency-Key`): la del job + el destinatario, en hex (<= 160 caracteres). */
export function recipientIdempotencyKey(jobKey: string, recipient: string): string {
  return `sp${createHash("sha256").update(`${jobKey}\u0000${recipient}`).digest("hex").slice(0, 48)}`;
}

export function createAdminAlertHandler(deps: AdminAlertHandlerDeps): JobHandler {
  const { sequelize, sender, logger } = deps;
  return async (job: JobContext): Promise<void> => {
    const { alert, ids } = describeAdminAlert(job.payload, job.tenantId);
    // Siempre solo ids y etiquetas en el log: nunca direcciones ni nombres.
    const fields = { jobId: job.id, type: job.type, alert, ...ids, attempt: job.attempt };
    if (deps.recipients.length === 0) {
      logger.warn(fields, "admin alert sin destinatario (ADMIN_ALERT_EMAIL vacio): no se envia");
      return;
    }
    // Para un aviso de tenant se lee su `slug` en la transaccion de ese tenant (nunca desde el payload).
    const tenantSlug =
      job.tenantId === null
        ? null
        : await withTenantContext(sequelize, job.tenantId, () => loadTenantSlug(job.tenantId!));
    let built: BuiltEmail;
    if (alert === "commercial_inquiry.new") {
      // La consulta se lee AL EJECUTAR (el outbox solo guarda el id), en un contexto `system` propio y sin loguear nada de ella.
      const row = await withSystemContext(sequelize, ({ transaction }) =>
        CommercialInquiryModel.findOne({ where: { id: ids.inquiryId! }, transaction }),
      );
      if (!row) {
        logger.warn(fields, "consulta comercial inexistente: no se envia el aviso");
        return;
      }
      built = buildCommercialInquiryEmail({
        inquiryId: row.id,
        name: row.name,
        email: row.email,
        phone: row.phone,
        message: row.message,
      });
    } else {
      built = buildAdminAlertEmail({ alert, ids, tenantSlug });
    }
    for (const recipient of deps.recipients) {
      await sender.send({
        from: { address: deps.fromAddress, name: "SmartProp" },
        to: [recipient],
        subject: built.subject,
        text: built.text,
        html: built.html,
        idempotencyKey: recipientIdempotencyKey(job.idempotencyKey, recipient),
        signal: job.signal,
      });
    }
    logger.info({ ...fields, recipients: deps.recipients.length }, "admin alert enviado");
  };
}
