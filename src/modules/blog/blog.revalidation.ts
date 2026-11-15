import { randomUUID } from "node:crypto";
import { PostRevalidatePayloadSchema, type PostRevalidateEvent } from "@smartprop/shared";
import type { Clock } from "../../shared/clock/index.js";
import { enqueue } from "../../shared/outbox/index.js";

/**
 * L08 · encola, EN LA TRANSACCION DEL CAMBIO, el job `revalidate` de una nota. El payload lleva solo IDs y la etiqueta
 * del evento (nunca titulo, texto ni autor; el tenant lo fija el contexto). El job es del MISMO tipo `revalidate` que el
 * de inmuebles: el handler distingue ambos por la clave `postId`.
 *
 * CADA CAMBIO ES UN JOB: la clave lleva un UUID propio del cambio, no el reloj ni `updatedAt` (con el reloj fijo de las
 * pruebas, o dos ediciones en el mismo milisegundo, una clave repetida seria descartada por el outbox dejando contenido
 * viejo en el sitio). Los jobs repetidos se consolidan al ejecutarse (ver `worker/handlers/revalidate.handler.ts`).
 */
export async function enqueuePostRevalidation(
  postId: string,
  event: PostRevalidateEvent,
  clock: Clock,
): Promise<void> {
  const payload = PostRevalidatePayloadSchema.parse({ postId, event });
  await enqueue(
    {
      type: "revalidate",
      idempotencyKey: `revalidate:${payload.event}:${payload.postId}:${randomUUID()}`,
      payload,
    },
    clock,
  );
}
