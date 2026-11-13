import { z } from "zod";
import {
  OutboxPayloadSchema,
  type HandlerRegistry,
  type JobContext,
  type JobHandler,
} from "../shared/outbox/index.js";

/**
 * HANDLERS PROVISIONALES (M2-05). Evitan que los avisos al superadmin terminen `failed` mientras no exista
 * la integracion de email (M5). NO ENVIAN NADA: validan el payload (solo ids y etiquetas, sin datos
 * personales), lo cruzan con el tenant del job, dejan un log `warn` con los ids (no son datos personales) y
 * marcan el job `done`.
 *
 * TODO(M5): reemplazar por el envio real de email al superadmin con la interfaz de email (implementacion
 * real y fake). Hasta entonces el aviso "hay un barrio por revisar" se ve en la bandeja del backoffice
 * (`GET /admin/catalog/reviews`) y el aviso de bloqueo de 2FA (`superadmin_2fa_locked`, D21.1) NO llega
 * por email: D21.1 SIGUE ABIERTA hasta M5. Por eso ambos avisos quedan en el log a nivel `warn` con sus ids
 * (`userId`, `kind`, `neighborhoodId`): sin eso el bloqueo de 2FA se perderia sin rastro.
 *
 * Ambos avisos viajan como `admin_alert`; se distinguen por la forma del payload y deben coincidir con el
 * tenant del job (el tenant sale de la columna `tenantId`, nunca del payload):
 * - alta de un barrio (M2-04):   `{ neighborhoodId, event: "neighborhood.pending_review" }`, job del tenant
 *   creador (`tenantId` NO nulo).
 * - revalidacion agotada (M3-05): `{ propertyId, event: "revalidation.failed" }`, job del tenant del inmueble.
 * - 2FA bloqueado (M1-10, D21.1): `{ template: "superadmin_2fa_locked", userId, kind }`, job global
 *   (`tenantId` NULO).
 * Cualquier otra forma, una clave que sugiera datos personales o un tenant que no corresponde se rechaza: el
 * job falla en vez de descartarse en silencio.
 */
const NeighborhoodPendingAlert = z.strictObject({
  neighborhoodId: z.uuid(),
  event: z.literal("neighborhood.pending_review"),
});

/** M3-05 (L08): la revalidacion del sitio agoto sus reintentos. Job del tenant del inmueble; solo su id. */
const RevalidationFailedAlert = z.strictObject({
  propertyId: z.uuid(),
  event: z.literal("revalidation.failed"),
});

const SuperadminTwoFactorLockedAlert = z.strictObject({
  template: z.literal("superadmin_2fa_locked"),
  userId: z.uuid(),
  kind: z.enum(["lock_first", "lock_repeat"]),
});

/** Lo unico que el handler necesita del logger (compatible con `pino`). */
export interface AlertLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export class AdminAlertPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminAlertPayloadError";
  }
}

export type AdminAlertKind =
  "neighborhood.pending_review" | "revalidation.failed" | "superadmin_2fa_locked";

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
    return { alert: "revalidation.failed", ids: { propertyId: revalidation.data.propertyId } };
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
  throw new AdminAlertPayloadError(
    "admin_alert desconocido: no coincide con ningun aviso conocido",
  );
}

/** Handler provisional de `admin_alert`: valida, registra los ids y termina (job `done`). */
export function createAdminAlertHandler(logger: AlertLogger): JobHandler {
  return (job: JobContext): Promise<void> => {
    try {
      const { alert, ids } = describeAdminAlert(job.payload, job.tenantId);
      logger.warn(
        { jobId: job.id, type: job.type, alert, ...ids, attempt: job.attempt },
        "admin alert sin envio de email (pendiente de M5): queda solo en el log",
      );
      return Promise.resolve();
    } catch (error) {
      // Siempre una promesa rechazada (nunca una excepcion sincrona): el runner cuenta el intento fallido.
      return Promise.reject(
        error instanceof Error ? error : new AdminAlertPayloadError("admin_alert invalido"),
      );
    }
  };
}

/** Registra los handlers provisionales en el registro del worker. Se borra cuando M5 registre los reales. */
export function registerProvisionalHandlers(registry: HandlerRegistry, logger: AlertLogger): void {
  registry.register("admin_alert", createAdminAlertHandler(logger));
}
