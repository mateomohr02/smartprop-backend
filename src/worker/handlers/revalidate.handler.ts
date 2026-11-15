import {
  PostRevalidatePayloadSchema,
  buildRevalidationTags,
  buildSiteRevalidationTags,
  postRevalidateTags,
} from "@smartprop/shared";
import { Op, type Sequelize } from "sequelize";
import { z } from "zod";
import { ListingModel } from "../../db/models/listing.model.js";
import { OutboxJobModel } from "../../db/models/outbox-job.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { SiteRevalidator } from "../../integrations/revalidate/index.js";
import type { Cipher } from "../../shared/crypto/aes-gcm.js";
import { enqueue, type JobContext, type JobHandler } from "../../shared/outbox/index.js";
import { withTenantContext } from "../../shared/tenancy/index.js";
import { SITE_REVALIDATION_EVENTS } from "../../modules/site-editor/site-editor.revalidation.js";

/**
 * HANDLER DE `revalidate` (L08). El job lleva solo IDs (`propertyId`, `listingId` opcional, `event`); todo lo
 * demas se lee al ejecutar, en la transaccion CORTA del tenant del job (`app.tenant_id`). La llamada HTTP al
 * sitio corre FUERA de toda transaccion (no retiene una conexion).
 *
 * 1. Lee el dominio y el `REVALIDATE_SECRET` cifrado del tenant, y las publicaciones del inmueble.
 *    Sin dominio no hay sitio desplegado (RT-18: el sitio no sale a produccion sin dominio propio): no hay
 *    nada que invalidar y el job termina `done`. Con dominio y sin secreto es un error de configuracion.
 * 2. Tags: `tenant:<id>:listings`, `tenant:<id>:sitemap`, `tenant:<id>:locations` y `listing:<id>` de cada
 *    publicacion del inmueble (L08). El `tenantId` sale del job, nunca del payload.
 * 3. `SiteRevalidator.revalidate` (con la clave de idempotencia del job). Invalidar un tag dos veces es inocuo.
 * 4. Consolidacion: tras el exito, los otros `revalidate` pendientes y ya vencidos del MISMO inmueble, encolados
 *    antes de empezar, quedan `done` (invalidan exactamente los mismos tags). Si la llamada falla no se tocan:
 *    ninguno se pierde.
 * 5. Reintentos con backoff: los hace el runner. En el ULTIMO intento fallido se encola un `admin_alert`
 *    (`event: "revalidation.failed"`, solo el `propertyId`) en la misma transaccion del tenant y se relanza
 *    el error: el job queda `failed` (visible en `GET /admin/outbox?status=failed`) y el aviso llega al superadmin.
 * Nada de lo que se registra o se guarda lleva el dominio, el secreto, los tags ni el cuerpo de la respuesta.
 */
const RevalidatePayload = z.strictObject({
  propertyId: z.uuid(),
  listingId: z.uuid().optional(),
  event: z.string(),
});

/**
 * M7-02: el mismo tipo de job `revalidate` tambien lo encola el blog, con `{ postId, event }` (solo ids y la etiqueta del
 * evento, estricto). Los distingue la clave `postId`: un payload con `propertyId` y `postId` juntos no es ninguno de los dos.
 * Tags de una nota (`postRevalidateTags`): `tenant:<id>:posts`, `tenant:<id>:sitemap` y `post:<id>`. El detalle de una nota
 * lleva ademas `tenant:<id>:listings`, que ya invalida cada cambio de una publicacion.
 */
/**
 * M9-02 (L07): `revalidate` de SITIO: publicar o revertir la configuracion, o cambiar las features del tenant. Lo encola el
 * backoffice (superadmin) con solo la etiqueta del evento (`{ event: "site.published" }`); el tenant es la columna `tenantId`
 * del job. Invalida los tags `tenant:<id>:site|sitemap|locations|listings` (`buildSiteRevalidationTags`).
 */
const SitePayload = z.strictObject({ event: z.enum(SITE_REVALIDATION_EVENTS) });

type RevalidateTarget =
  | { kind: "property"; propertyId: string; listingId: string | undefined }
  | { kind: "post"; postId: string; payload: z.infer<typeof PostRevalidatePayloadSchema> }
  | { kind: "site" };

function parseTarget(payload: Readonly<Record<string, unknown>>): RevalidateTarget {
  if (SitePayload.safeParse(payload).success) return { kind: "site" };
  if ("postId" in payload) {
    const post = PostRevalidatePayloadSchema.safeParse(payload);
    if (!post.success) throw new RevalidateJobError("payload de revalidate invalido");
    return { kind: "post", postId: post.data.postId, payload: post.data };
  }
  const property = RevalidatePayload.safeParse(payload);
  if (!property.success) throw new RevalidateJobError("payload de revalidate invalido");
  return {
    kind: "property",
    propertyId: property.data.propertyId,
    listingId: property.data.listingId,
  };
}

export interface RevalidateLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface RevalidateHandlerDeps {
  sequelize: Sequelize;
  revalidator: SiteRevalidator;
  cipher: Cipher;
  logger: RevalidateLogger;
  /** Intentos totales del runner (`WORKER_MAX_ATTEMPTS`): el ultimo intento fallido dispara el aviso. */
  maxAttempts: number;
}

export class RevalidateJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RevalidateJobError";
  }
}

/**
 * Tags a invalidar (L08): una sola definicion en `@smartprop/shared` (la misma que usa el sitio para
 * etiquetar y validar). Se reexporta para los llamadores y las pruebas existentes. El tenant sale del job.
 */
export { buildRevalidationTags };

export function createRevalidateHandler(deps: RevalidateHandlerDeps): JobHandler {
  const { sequelize, revalidator, cipher, logger } = deps;

  async function raiseAlert(
    job: JobContext,
    tenantId: string,
    target: RevalidateTarget,
  ): Promise<void> {
    try {
      await withTenantContext(sequelize, tenantId, () =>
        enqueue(
          {
            type: "admin_alert",
            idempotencyKey: `revalidation-failed:${job.id}`,
            payload: {
              ...(target.kind === "post"
                ? { postId: target.postId }
                : target.kind === "property"
                  ? { propertyId: target.propertyId }
                  : {}),
              event: "revalidation.failed",
            },
          },
          job.clock,
        ),
      );
    } catch {
      // El aviso es secundario: si falla, el job igual queda `failed` y se ve en el backoffice.
      logger.warn({ jobId: job.id }, "no se pudo encolar el aviso de revalidacion fallida");
    }
  }

  return async (job) => {
    const tenantId = job.tenantId;
    if (tenantId === null) throw new RevalidateJobError("revalidate exige un job de tenant");
    const target = parseTarget(job.payload);
    const startedAt = job.clock.now();

    const { domain, secretEnc, listingIds } = await withTenantContext(
      sequelize,
      tenantId,
      async ({ transaction }) => {
        const tenant = await TenantModel.findOne({
          where: { id: tenantId },
          attributes: ["id", "domain", "revalidateSecretEnc"],
          transaction,
        });
        // Una nota no necesita leer publicaciones: sus tags salen solo de su id.
        const listings =
          target.kind === "property"
            ? await ListingModel.findAll({
                where: { tenantId, propertyId: target.propertyId },
                attributes: ["id"],
                transaction,
              })
            : [];
        return {
          domain: tenant?.domain ?? null,
          secretEnc: tenant?.revalidateSecretEnc ?? null,
          listingIds: listings.map((listing) => listing.id),
        };
      },
    );

    if (!domain) {
      logger.info(
        { jobId: job.id, type: job.type },
        "revalidate omitido: el tenant no tiene dominio",
      );
      return;
    }
    try {
      if (!secretEnc) throw new RevalidateJobError("el tenant no tiene REVALIDATE_SECRET");
      const secret = cipher.decrypt(secretEnc, tenantId);
      await revalidator.revalidate({
        host: domain,
        secret,
        tags:
          target.kind === "post"
            ? postRevalidateTags(tenantId, target.payload)
            : target.kind === "site"
              ? buildSiteRevalidationTags(tenantId)
              : buildRevalidationTags(
                  tenantId,
                  target.listingId ? [...listingIds, target.listingId] : listingIds,
                ),
        idempotencyKey: job.idempotencyKey,
        signal: job.signal,
      });
    } catch (error) {
      if (job.attempt >= deps.maxAttempts) await raiseAlert(job, tenantId, target);
      throw error;
    }

    // Los jobs de sitio no se consolidan (cada publicacion es su propia version: una clave por version).
    if (target.kind === "site") return;

    await withTenantContext(sequelize, tenantId, async ({ transaction }) => {
      const [consolidated] = await OutboxJobModel.update(
        { status: "done", lastError: null },
        {
          where: {
            tenantId,
            type: "revalidate",
            status: "pending",
            id: { [Op.ne]: job.id },
            // Encolados antes de empezar (su `nextRunAt` sale del reloj al encolar) y ya vencidos.
            nextRunAt: { [Op.lt]: startedAt },
            ...(target.kind === "post"
              ? { "payload.postId": target.postId }
              : { "payload.propertyId": target.propertyId }),
          },
          transaction,
        },
      );
      if (consolidated > 0) {
        logger.info({ jobId: job.id, consolidated }, "revalidate: jobs repetidos consolidados");
      }
    });
  };
}
