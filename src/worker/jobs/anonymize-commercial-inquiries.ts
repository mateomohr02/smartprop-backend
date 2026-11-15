import { commercialInquiryAnonymizeCutoff } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { createCommercialInquiryRepository } from "../../db/repositories/commercial-inquiry.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { withSystemContext } from "../../shared/tenancy/index.js";

/**
 * RETENCION DE CONSULTAS COMERCIALES (cron `commercial-retention`, M10-02, D6): a los 90 dias de `createdAt` anula nombre, email,
 * telefono y mensaje y fija `anonymizedAt`, sin importar si fue leida o archivada (`readAt` y `archivedAt` sobreviven). La tabla es
 * GLOBAL: NO recorre tenants. Una sola transaccion `system` y una sola sentencia (el trigger de la base solo deja a `system` anonimizar).
 * IDEMPOTENTE: las ya anonimizadas no se tocan. El reloj se inyecta. No loguea datos personales: solo la cantidad.
 */
export interface AnonymizeCommercialDeps {
  sequelize: Sequelize;
  logger?: RunnerLogger;
}

export async function anonymizeCommercialInquiries(
  deps: AnonymizeCommercialDeps,
  clock: Clock,
): Promise<{ anonymized: number }> {
  const now = clock.now();
  const cutoff = commercialInquiryAnonymizeCutoff(now);
  const anonymized = await withSystemContext(deps.sequelize, () =>
    createCommercialInquiryRepository(deps.sequelize).anonymizeOlderThan(cutoff, now),
  );
  if (anonymized > 0) deps.logger?.info({ anonymized }, "consultas comerciales anonimizadas");
  return { anonymized };
}
