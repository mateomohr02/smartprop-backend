import { randomUUID } from "node:crypto";
import type { Clock } from "../../shared/clock/index.js";
import { enqueue } from "../../shared/outbox/index.js";

/** Etiquetas tecnicas del evento (el handler del worker arma con ellas los tags `tenant:<id>:*`). */
export type RevalidationEvent =
  | "listing.updated"
  | "listing.published"
  | "listing.reactivated"
  | "listing.paused"
  | "listing.closed"
  | "property.updated"
  | "media.changed";

/** Estados que ya fueron publicos alguna vez: un borrador nunca lo fue, no hay nada que revalidar. */
export function needsRevalidation(status: string): boolean {
  return status === "published" || status === "paused" || status === "closed";
}

/**
 * L08 · encola, EN LA TRANSACCION DEL CAMBIO, el job `revalidate` del inmueble. UNICO punto de encolado de
 * revalidacion (publicaciones, inmueble y medios). El payload lleva solo IDs y la etiqueta del evento (nunca
 * datos del inmueble ni el tenant: lo fija el contexto).
 *
 * CADA CAMBIO ES UN JOB: la clave lleva un UUID propio del cambio. No se deriva de `updatedAt` ni del reloj:
 * un cambio que no toca columnas de la fila (p. ej. solo traducciones) no mueve `updatedAt`, y una clave
 * repetida seria descartada por el outbox (`ON CONFLICT DO NOTHING`) dejando contenido viejo en el sitio.
 * Los jobs repetidos se consolidan al ejecutarse (ver `worker/handlers/revalidate.handler.ts`).
 */
export async function enqueueRevalidation(
  input: {
    propertyId: string;
    /** Ausente en los cambios de medios (afectan a todas las publicaciones del inmueble). */
    listingId?: string;
    event: RevalidationEvent;
  },
  clock: Clock,
): Promise<void> {
  await enqueue(
    {
      type: "revalidate",
      idempotencyKey: `revalidate:${input.event}:${input.listingId ?? input.propertyId}:${randomUUID()}`,
      payload: {
        propertyId: input.propertyId,
        ...(input.listingId ? { listingId: input.listingId } : {}),
        event: input.event,
      },
    },
    clock,
  );
}
