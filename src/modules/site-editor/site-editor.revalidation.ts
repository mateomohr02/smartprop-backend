import { randomUUID } from "node:crypto";
import { OutboxJobModel } from "../../db/models/outbox-job.model.js";
import type { Clock } from "../../shared/clock/index.js";
import { IdempotencyKeySchema, OutboxPayloadSchema } from "../../shared/outbox/payload.js";
import type { Sequelize } from "sequelize";
import { requireContext, withAuditTenant } from "../../shared/tenancy/index.js";

/** Etiquetas del evento de sitio (el handler `revalidate` del worker arma los tags `tenant:<id>:*` con el tenant del job). */
export const SITE_REVALIDATION_EVENTS = [
  "site.published",
  "site.rolled_back",
  "site.features_changed",
] as const;
export type SiteRevalidationEvent = (typeof SITE_REVALIDATION_EVENTS)[number];

/**
 * L07 · encola, EN LA TRANSACCION DEL SUPERADMIN que publica, el `revalidate` del sitio de UN tenant. El `enqueue` comun
 * del outbox solo acepta `admin_alert` sin tenant fuera de un contexto de tenant; el backoffice necesita el job de
 * `revalidate` del tenant que edita: lo permite la politica `superadmin_revalidate_insert` (migracion 043) y el guard
 * (`superadminInsertTypes`). El payload lleva SOLO la etiqueta del evento (sin ids ni datos: el tenant es la columna
 * `tenantId` del job, que es lo que usa el worker para abrir su transaccion).
 *
 * `idempotencyKey` es la de `buildSitePublishRevalidation` (`site:<tenant>:v<N>:revalidate`): republicar la misma
 * version no duplica el job. Los cambios que no tienen version (features) usan una clave con un UUID propio.
 */
export async function enqueueSiteRevalidation(
  input: { tenantId: string; event: SiteRevalidationEvent; idempotencyKey?: string },
  clock: Clock,
  sequelize: Sequelize,
): Promise<void> {
  const key = IdempotencyKeySchema.parse(
    input.idempotencyKey ?? `site:${input.tenantId.toLowerCase()}:${input.event}:${randomUUID()}`,
  );
  const payload = OutboxPayloadSchema.parse({ event: input.event });
  const context = requireContext();
  await withAuditTenant(sequelize, input.tenantId, () =>
    OutboxJobModel.bulkCreate(
      [
        {
          tenantId: input.tenantId,
          type: "revalidate",
          payload,
          idempotencyKey: `${input.tenantId}:${key}`,
          status: "pending",
          attempts: 0,
          nextRunAt: clock.now(),
          lastError: null,
        },
      ],
      { ignoreDuplicates: true, returning: false, transaction: context.transaction },
    ),
  );
}
