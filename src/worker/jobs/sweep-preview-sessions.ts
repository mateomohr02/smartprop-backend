import { Op, type Sequelize } from "sequelize";
import { SitePreviewSessionModel } from "../../db/models/site-preview-session.model.js";
import { SitePreviewUseModel } from "../../db/models/site-preview-use.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { Clock } from "../../shared/clock/index.js";
import type { ErrorRecorder } from "../../shared/errorlog/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { sanitizeError } from "../../shared/outbox/index.js";
import { withSystemContext, withTenantContext } from "../../shared/tenancy/index.js";

export interface SweepPreviewSessionsDeps {
  sequelize: Sequelize;
  errorLog?: ErrorRecorder;
  logger?: RunnerLogger;
}

export interface SweepPreviewSessionsSummary {
  tenants: number;
  /** Sesiones de vista previa vencidas que se borraron. */
  sessionsDeleted: number;
  /** `jti` de vista previa ya vencidos que se borraron. */
  usesDeleted: number;
  tenantErrors: number;
}

/**
 * CRON `preview-sessions` (M9-02): borra las sesiones de la vista previa del sitio y los `jti` canjeados que ya vencieron
 * (`SitePreviewSession`, `SitePreviewUse`). La sesion dura 900 s y el token 300 s: lo vencido ya no sirve para nada. Se
 * limpia tambien al crear una sesion de un tenant, pero un tenant sin actividad dejaria filas viejas; este job las barre.
 *
 * Aislamiento (D20): `system` solo LISTA los tenants; cada uno se trabaja en SU transaccion con `SET LOCAL app.tenant_id`
 * y RLS (esas tablas no tienen politica para `system`). IDEMPOTENTE (borra por vencimiento); un tenant que falla se
 * registra con un tipo fijo y no frena a los demas. El reloj se inyecta. Nunca loguea ids ni hashes de sesion.
 */
export async function sweepPreviewSessions(
  deps: SweepPreviewSessionsDeps,
  clock: Clock,
  options: { tenantIds?: readonly string[] } = {},
): Promise<SweepPreviewSessionsSummary> {
  const { sequelize, errorLog, logger } = deps;
  const now = clock.now();
  const summary: SweepPreviewSessionsSummary = {
    tenants: 0,
    sessionsDeleted: 0,
    usesDeleted: 0,
    tenantErrors: 0,
  };
  const all = await withSystemContext(sequelize, async () => {
    const tenants = await TenantModel.findAll({
      attributes: ["id", "status"],
      order: [["id", "ASC"]],
    });
    return tenants.filter((tenant) => tenant.status !== "purged").map((tenant) => tenant.id);
  });
  const only = options.tenantIds ? new Set(options.tenantIds) : undefined;
  const tenantIds = only ? all.filter((id) => only.has(id)) : all;
  summary.tenants = tenantIds.length;

  for (const tenantId of tenantIds) {
    try {
      const deleted = await withTenantContext(sequelize, tenantId, async () => ({
        sessions: await SitePreviewSessionModel.destroy({
          where: { tenantId, expiresAt: { [Op.lte]: now } },
        }),
        uses: await SitePreviewUseModel.destroy({
          where: { tenantId, expiresAt: { [Op.lte]: now } },
        }),
      }));
      summary.sessionsDeleted += deleted.sessions;
      summary.usesDeleted += deleted.uses;
    } catch (error) {
      summary.tenantErrors += 1;
      logger?.error(
        { tenantId, error: sanitizeError(error) },
        "preview-sessions: fallo la limpieza de un tenant",
      );
      await errorLog?.recordError({
        source: "api",
        errorType: "PreviewSessionSweepFailed",
        message:
          "La limpieza de sesiones de vista previa fallo para una inmobiliaria: se reintenta en la proxima corrida",
        route: "worker:preview-sessions",
        tenantId,
      });
    }
  }
  return summary;
}
