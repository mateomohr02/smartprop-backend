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
 * personales), dejan una linea de log sin datos personales y marcan el job `done`.
 *
 * TODO(M5): reemplazar por el envio real de email al superadmin con la interfaz de email (implementacion
 * real y fake). Hasta entonces el aviso "hay un barrio por revisar" se ve en la bandeja del backoffice
 * (`GET /admin/catalog/reviews`) y el aviso de bloqueo de 2FA (`superadmin_2fa_locked`, D21.1) NO llega
 * por email: D21.1 sigue incompleta de punta a punta hasta M5.
 *
 * Ambos avisos viajan como `admin_alert`; se distinguen por la forma del payload:
 * - alta de un barrio (M2-04):   `{ neighborhoodId, event: "neighborhood.pending_review" }` (job del tenant creador).
 * - 2FA bloqueado (M1-10, D21.1): `{ template: "superadmin_2fa_locked", userId, kind }` (job global, sin tenant).
 * Cualquier otra forma, o una clave que sugiera datos personales, se rechaza: el job falla en vez de
 * descartarse en silencio.
 */
const NeighborhoodPendingAlert = z.strictObject({
  neighborhoodId: z.uuid(),
  event: z.literal("neighborhood.pending_review"),
});

const SuperadminTwoFactorLockedAlert = z.strictObject({
  template: z.literal("superadmin_2fa_locked"),
  userId: z.uuid(),
  kind: z.enum(["lock_first", "lock_repeat"]),
});

/** Lo unico que el handler necesita del logger (compatible con `pino`). */
export interface AlertLogger {
  info(obj: Record<string, unknown>, msg: string): void;
}

export class AdminAlertPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminAlertPayloadError";
  }
}

/**
 * Clasifica el payload de un `admin_alert`. Lanza `AdminAlertPayloadError` (con un mensaje que nombra la
 * clave y nunca el valor) si no es ninguna de las formas conocidas.
 */
export function classifyAdminAlert(
  payload: Readonly<Record<string, unknown>>,
): "neighborhood.pending_review" | "superadmin_2fa_locked" {
  // Primero la lista blanca general del outbox (rechaza claves con pinta de dato personal por su nombre).
  const general = OutboxPayloadSchema.safeParse(payload);
  if (!general.success) {
    const issue = general.error.issues[0];
    throw new AdminAlertPayloadError(
      `payload de admin_alert invalido${issue?.path.length ? ` (${issue.path.join(".")})` : ""}`,
    );
  }
  if (NeighborhoodPendingAlert.safeParse(payload).success) return "neighborhood.pending_review";
  if (SuperadminTwoFactorLockedAlert.safeParse(payload).success) return "superadmin_2fa_locked";
  throw new AdminAlertPayloadError(
    "admin_alert desconocido: no coincide con ningun aviso conocido",
  );
}

/** Handler provisional de `admin_alert`: valida, registra sin datos personales y termina (job `done`). */
export function createAdminAlertHandler(logger: AlertLogger): JobHandler {
  return (job: JobContext): Promise<void> => {
    try {
      const alert = classifyAdminAlert(job.payload);
      logger.info(
        { jobId: job.id, type: job.type, alert, attempt: job.attempt },
        "admin alert recibido: el envio de email llega con la integracion de email (M5)",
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
