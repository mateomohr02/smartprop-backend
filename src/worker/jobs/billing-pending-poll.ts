import type { Sequelize } from "sequelize";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { MercadoPagoClient } from "../../integrations/mercadopago/index.js";
import { createPendingService } from "../../modules/billing/billing.pending.service.js";
import { createPaymentsService } from "../../modules/billing/billing.payments.service.js";
import { DEFAULT_BILLING_CONFIG } from "../../modules/billing/billing.config.js";
import type { Clock } from "../../shared/clock/index.js";
import type { ErrorRecorder } from "../../shared/errorlog/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { sanitizeError } from "../../shared/outbox/index.js";
import { withSystemContext } from "../../shared/tenancy/index.js";

export interface BillingPendingPollDeps {
  sequelize: Sequelize;
  provider: MercadoPagoClient;
  errorLog?: ErrorRecorder | undefined;
  logger?: RunnerLogger | undefined;
  /** Dias de espera tras el vencimiento para un cobro con un pago `pending` en el proveedor. */
  pendingPaymentGraceDays?: number;
  /** Dias hacia atras al buscar los pagos de una preaprobacion pendiente. */
  lookbackDays?: number;
}

export interface BillingPendingPollSummary {
  tenants: number;
  charges: number;
  applied: number;
  expired: number;
  preapprovalsCleared: number;
  /** Tenants cuya pasada fallo (se registra y se sigue con el resto; se reintenta en la proxima corrida). */
  tenantErrors: number;
}

/**
 * CRON `billing-pending-poll` (D43.6, D43.7): cada pocos minutos consulta lo que esta pendiente en Mercado Pago, por si el
 * webhook no llega (los medios offline se acreditan horas despues y las notificaciones de suscripciones pueden venir sin firma):
 *  - cobros `pending`: busca sus pagos por `chg:<id>`, los aplica con el mismo nucleo que el webhook y vence los links vencidos;
 *  - preaprobaciones pendientes: descarta las que Mercado Pago dio de baja y aplica el pago de las autorizadas;
 *  - reintenta el monto de la preaprobacion tras un upgrade.
 * Aislamiento (D20): `system` solo LISTA los tenants; cada uno se trabaja en SU transaccion (`app.tenant_id`) y se consulta al
 * proveedor SIN transaccion abierta. Con varias replicas, el candado de `cronTask` (advisory lock) evita que corra doble, y cada
 * pago se aplica con el cobro bloqueado (`FOR UPDATE`) e idempotencia por (proveedor, pago): correrlo dos veces da lo mismo.
 * Un tenant que falla no frena a los demas; el registro lleva solo el id del tenant.
 */
export async function runBillingPendingPoll(
  deps: BillingPendingPollDeps,
  clock: Clock,
  options: { tenantIds?: readonly string[] } = {},
): Promise<BillingPendingPollSummary> {
  const { sequelize, provider, errorLog, logger } = deps;
  const summary: BillingPendingPollSummary = {
    tenants: 0,
    charges: 0,
    applied: 0,
    expired: 0,
    preapprovalsCleared: 0,
    tenantErrors: 0,
  };
  const payments = createPaymentsService({ sequelize, clock, provider, errorLog, logger });
  const pending = createPendingService({
    sequelize,
    clock,
    provider,
    payments,
    errorLog,
    logger,
    config: {
      pendingPaymentGraceDays:
        deps.pendingPaymentGraceDays ?? DEFAULT_BILLING_CONFIG.pendingPaymentGraceDays,
      reconcileLookbackDays: deps.lookbackDays ?? DEFAULT_BILLING_CONFIG.reconcileLookbackDays,
    },
  });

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
      const result = await pending.pollTenant(tenantId);
      summary.charges += result.charges;
      summary.applied += result.applied;
      summary.expired += result.expired;
      summary.preapprovalsCleared += result.preapprovalsCleared;
    } catch (error) {
      summary.tenantErrors += 1;
      logger?.error(
        { tenantId, error: sanitizeError(error) },
        "billing-pending-poll tenant failed",
      );
      await errorLog?.recordError({
        source: "api",
        errorType: "BillingPendingPollFailed",
        message:
          "La consulta de cobros pendientes con Mercado Pago fallo para una inmobiliaria: se reintenta en la proxima corrida",
        route: "worker:billing-pending-poll",
        tenantId,
      });
    }
  }
  return summary;
}
