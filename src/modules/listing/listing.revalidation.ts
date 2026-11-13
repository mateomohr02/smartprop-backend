import { randomUUID } from "node:crypto";
import type { Clock } from "../../shared/clock/index.js";
import { enqueue } from "../../shared/outbox/index.js";

/** Etiquetas tecnicas del evento (el handler de M3-05 las usa para armar los tags `tenant:<id>:*`). */
export type RevalidationEvent =
  | "listing.updated"
  | "listing.published"
  | "listing.reactivated"
  | "listing.paused"
  | "listing.closed"
  | "property.updated";

/** Estados que ya fueron publicos alguna vez: un borrador nunca lo fue, no hay nada que revalidar. */
export function needsRevalidation(status: string): boolean {
  return status === "published" || status === "paused" || status === "closed";
}

/**
 * L08 · encola, EN LA TRANSACCION DEL CAMBIO, el job `revalidate` de una publicacion. El payload lleva solo
 * IDs y la etiqueta del evento (nunca datos del inmueble ni el tenant: lo fija el contexto). Una clave por
 * cambio: dos cambios seguidos generan dos jobs; el worker (M3-05) los consolida al ejecutarlos.
 */
export async function enqueueRevalidation(
  input: { listingId: string; propertyId: string; event: RevalidationEvent },
  clock: Clock,
): Promise<void> {
  await enqueue(
    {
      type: "revalidate",
      idempotencyKey: `revalidate:listing:${input.listingId}:${randomUUID()}`,
      payload: { listingId: input.listingId, propertyId: input.propertyId, event: input.event },
    },
    clock,
  );
}
