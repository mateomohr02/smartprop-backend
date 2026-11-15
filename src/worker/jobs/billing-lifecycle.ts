import type { Sequelize } from "sequelize";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { ExportStorage } from "../../integrations/export-storage/index.js";
import { createLifecycleService } from "../../modules/billing/billing.lifecycle.service.js";
import type { Clock } from "../../shared/clock/index.js";
import type { ErrorRecorder } from "../../shared/errorlog/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { sanitizeError } from "../../shared/outbox/index.js";
import { withSystemContext } from "../../shared/tenancy/index.js";

export interface BillingLifecycleDeps {
  sequelize: Sequelize;
  storage: ExportStorage;
  errorLog?: ErrorRecorder | undefined;
  logger?: RunnerLogger | undefined;
}

export interface BillingLifecycleSummary {
  tenants: number;
  /** Transiciones de L11 aplicadas (suma de todos los tenants). */
  steps: number;
  /** Archivos de exportacion vencidos que se borraron. */
  exportsExpired: number;
  /** Archivos de pedidos fallidos o colgados que se borraron (D25). */
  exportsCleaned: number;
  /** Tenants cuya pasada fallo (se registra y se sigue con el resto; se reintenta en la proxima corrida). */
  tenantErrors: number;
}

/**
 * CRON `billing-lifecycle` (L11, D11, D24, M8-04): ciclo de vida del tenant por suscripcion y retencion de las exportaciones,
 * con el reloj inyectado. Se programa cada pocos minutos y es IDEMPOTENTE: cada plazo se aplica una sola vez (el estado de
 * origen del paso lo exige) y cada aviso lleva su clave de idempotencia por ciclo de impago y plantilla, asi que correrlo dos
 * veces o con el cron caido varios dias da el mismo resultado (los pasos pendientes se aplican TODOS, en orden).
 *
 * Aislamiento (D20): `system` solo LISTA los tenants (`id`, `status`, `timezone`); cada uno se trabaja en SU transaccion con
 * `app.tenant_id` y RLS (el unico cambio con `system` es `Tenant.status`, ver `createTenantStatusRepository`). Un tenant que
 * falla no frena a los demas: se registra con un tipo fijo en `ErrorLog` (solo el id del tenant).
 */
export async function runBillingLifecycle(
  deps: BillingLifecycleDeps,
  clock: Clock,
  options: { tenantIds?: readonly string[] } = {},
): Promise<BillingLifecycleSummary> {
  const { sequelize, storage, errorLog, logger } = deps;
  const summary: BillingLifecycleSummary = {
    tenants: 0,
    steps: 0,
    exportsExpired: 0,
    exportsCleaned: 0,
    tenantErrors: 0,
  };
  const service = createLifecycleService({ sequelize, clock });

  const all = await withSystemContext(sequelize, async () => {
    const tenants = await TenantModel.findAll({
      attributes: ["id", "status", "timezone"],
      order: [["id", "ASC"]],
    });
    return tenants.map((tenant) => ({
      id: tenant.id,
      status: tenant.status,
      timezone: tenant.timezone,
    }));
  });
  const only = options.tenantIds ? new Set(options.tenantIds) : undefined;
  const tenants = only ? all.filter((tenant) => only.has(tenant.id)) : all;
  summary.tenants = tenants.length;

  for (const tenant of tenants) {
    try {
      if (tenant.status !== "purged") summary.steps += (await service.runForTenant(tenant)).steps;
      summary.exportsExpired += await service.expireExports(tenant.id, storage);
      summary.exportsCleaned += await service.cleanupFailedExports(tenant.id, storage);
    } catch (error) {
      summary.tenantErrors += 1;
      logger?.error(
        { tenantId: tenant.id, error: sanitizeError(error) },
        "billing-lifecycle tenant failed",
      );
      await errorLog?.recordError({
        source: "api",
        errorType: "BillingLifecycleFailed",
        message:
          "El ciclo de suscripcion fallo para una inmobiliaria: se reintenta en la proxima corrida",
        route: "worker:billing-lifecycle",
        tenantId: tenant.id,
      });
    }
  }
  return summary;
}
