import { utcDayKey } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { TenantModel } from "../../db/models/tenant.model.js";
import { createDailySaltRepository } from "../../db/repositories/daily-salt.repository.js";
import { createMetricSummaryRepository } from "../../db/repositories/metric-summary.repository.js";
import { SUMMARY_BACKLOG_ALERT_DAYS } from "../../modules/metrics/metrics.config.js";
import { createMetricSummaryService } from "../../modules/metrics/metrics.summary.service.js";
import type { Clock } from "../../shared/clock/index.js";
import type { ErrorRecorder } from "../../shared/errorlog/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { sanitizeError } from "../../shared/outbox/index.js";
import { withSystemContext, withTenantContext } from "../../shared/tenancy/index.js";

export interface SummarizeMetricsDeps {
  sequelize: Sequelize;
  errorLog?: ErrorRecorder;
  logger?: RunnerLogger;
  /** Tope de dias por tenant y corrida. */
  maxDaysPerRun?: number;
}

export interface SummarizeMetricsSummary {
  tenants: number;
  /** Dias resumidos (suma de todos los tenants). */
  daysSummarized: number;
  /** Filas de crudo borradas por la retencion (eventos y busquedas). */
  rawDeleted: number;
  /** Busquedas que no se pudieron resolver a ids del catalogo (no entran al resumen). */
  unresolvedSearches: number;
  /** Sales diarias descartadas (D3: a las 24 h). */
  saltsDeleted: number;
  /** Tenants que encontraron mas de `SUMMARY_BACKLOG_ALERT_DAYS` dias vencidos sin resumir (cron con atraso; se alerta). */
  tenantsWithBacklog: number;
  /** Tenants cuya pasada fallo (se registra y se sigue con el resto; su crudo NO se borra). */
  tenantErrors: number;
}

/**
 * CRON `metrics-summary` (L06, D3, M6-03): resumen nocturno de metricas y retencion del crudo. Se programa cada pocos
 * minutos y es IDEMPOTENTE: por cada tenant resume solo los dias vencidos (pasaron las 03:00 de SU zona horaria) que
 * todavia no tienen marcador, asi que correrlo dos veces o con el cron caido varios dias da el mismo resultado.
 *
 * Aislamiento (D20): `system` solo LISTA los tenants (`Tenant.id`, `timezone`, `status`); cada uno se trabaja en SU
 * transaccion con `SET LOCAL app.tenant_id` y RLS. El resumen y la retencion son dos transacciones del mismo tenant: la
 * retencion corre solo si el resumen termino bien (L06: "todo OK" antes de borrar) y solo borra crudo que un dia ya
 * resumido cubre (MET-07). Un tenant que falla no frena a los demas: se registra con un tipo fijo en `ErrorLog`
 * (alerta del backoffice, sin datos personales: solo el id del tenant) y se reintenta en la proxima corrida.
 *
 * Tambien descarta las sales diarias vencidas (D3: la sal se descarta a las 24 h): global, sin tenant y con el `now()`
 * de la base como cota.
 */
export async function summarizeMetrics(
  deps: SummarizeMetricsDeps,
  clock: Clock,
  options: { tenantIds?: readonly string[] } = {},
): Promise<SummarizeMetricsSummary> {
  const { sequelize, errorLog, logger } = deps;
  const summary: SummarizeMetricsSummary = {
    tenants: 0,
    daysSummarized: 0,
    rawDeleted: 0,
    unresolvedSearches: 0,
    saltsDeleted: 0,
    tenantsWithBacklog: 0,
    tenantErrors: 0,
  };
  const now = clock.now();
  const service = createMetricSummaryService({
    repository: createMetricSummaryRepository(sequelize),
    ...(deps.maxDaysPerRun === undefined ? {} : { maxDaysPerRun: deps.maxDaysPerRun }),
  });

  // Sales vencidas: tabla global; mejor esfuerzo (un fallo no frena el resumen).
  try {
    summary.saltsDeleted = await createDailySaltRepository(sequelize).deleteExpired(utcDayKey(now));
  } catch (error) {
    logger?.error(
      { error: sanitizeError(error) },
      "metrics-summary: no se pudieron descartar las sales",
    );
  }

  const all = await withSystemContext(sequelize, async () => {
    const tenants = await TenantModel.findAll({
      attributes: ["id", "timezone", "status"],
      order: [["id", "ASC"]],
    });
    // Un tenant purgado ya no tiene datos que resumir.
    return tenants
      .filter((tenant) => tenant.status !== "purged")
      .map((tenant) => ({ id: tenant.id, timezone: tenant.timezone }));
  });
  const only = options.tenantIds ? new Set(options.tenantIds) : undefined;
  const tenants = only ? all.filter((tenant) => only.has(tenant.id)) : all;
  summary.tenants = tenants.length;

  for (const tenant of tenants) {
    try {
      const result = await withTenantContext(sequelize, tenant.id, () =>
        service.summarizeTenant(tenant.id, tenant.timezone, now),
      );
      summary.daysSummarized += result.days.length;
      summary.unresolvedSearches += result.unresolvedSearches;
      if (result.backlogDays > SUMMARY_BACKLOG_ALERT_DAYS) {
        // Cron con atraso (caido o tenant sin marcadores): el panel solo calcula en vivo los dias mas recientes, asi que el
        // backoffice tiene que verlo. Tipo y texto FIJOS: solo el id del tenant, nunca datos de la inmobiliaria ni PII.
        summary.tenantsWithBacklog += 1;
        await errorLog?.recordError({
          source: "api",
          errorType: "MetricSummaryBacklog",
          message:
            "El resumen nocturno de metricas tenia mas de 2 dias vencidos sin resumir para una inmobiliaria: el panel muestra en vivo solo los dias mas recientes hasta que se ponga al dia",
          route: "worker:metrics-summary",
          tenantId: tenant.id,
        });
      }
      // Solo si el resumen salio bien: el crudo con resumen de mas de 30 dias se borra.
      const deleted = await withTenantContext(sequelize, tenant.id, () =>
        service.retainRaw(tenant.id, now),
      );
      summary.rawDeleted += deleted.events + deleted.searches;
    } catch (error) {
      summary.tenantErrors += 1;
      logger?.error(
        { tenantId: tenant.id, error: sanitizeError(error) },
        "metrics-summary tenant failed",
      );
      await errorLog?.recordError({
        source: "api",
        errorType: "MetricSummaryFailed",
        message:
          "El resumen nocturno de metricas fallo para una inmobiliaria: el crudo no se borra y se reintenta en la proxima corrida",
        route: "worker:metrics-summary",
        tenantId: tenant.id,
      });
    }
  }
  return summary;
}
