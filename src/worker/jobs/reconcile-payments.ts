import {
  buildMercadoPagoChargeReference,
  buildMercadoPagoExternalReference,
  type ProviderPayment,
} from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { ChargeModel } from "../../db/models/charge.model.js";
import { PaymentModel } from "../../db/models/payment.model.js";
import { SubscriptionModel } from "../../db/models/subscription.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { MercadoPagoClient } from "../../integrations/mercadopago/index.js";
import { createPaymentsService } from "../../modules/billing/billing.payments.service.js";
import type { Clock } from "../../shared/clock/index.js";
import type { ErrorRecorder } from "../../shared/errorlog/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { sanitizeError } from "../../shared/outbox/index.js";
import { withSystemContext, withTenantContext } from "../../shared/tenancy/index.js";

export interface ReconcilePaymentsDeps {
  sequelize: Sequelize;
  provider: MercadoPagoClient;
  errorLog?: ErrorRecorder | undefined;
  logger?: RunnerLogger | undefined;
  /** Cuantos dias hacia atras se comparan los pagos (por defecto 40: mas que un ciclo mensual con su mora). */
  lookbackDays?: number;
}

export interface ReconcilePaymentsSummary {
  tenants: number;
  /** Pagos que el proveedor informa en la ventana (suma de todos los tenants). */
  providerPayments: number;
  /** Pagos que la base no tenia (o con otro estado) y la conciliacion aplico: un webhook perdido. */
  repaired: number;
  /** Pagos que ya estaban al dia (misma clave de idempotencia). */
  inSync: number;
  /** Pagos que el proveedor informa y no se pudieron ubicar o tienen inconsistencias (ya alertados, sin cambios de estado). */
  unmatched: number;
  /** Pagos que dejaron una alerta del equipo (aprobado sin ubicar, retenido, mediacion, reembolso...): un subconjunto visible. */
  alerts: number;
  /** Pagos que la base tiene en la ventana y el proveedor ya no informa: se cuentan, no se tocan. */
  missingAtProvider: number;
  /** Tenants cuya pasada fallo (se registra y se sigue con el resto; se reintenta en la proxima corrida). */
  tenantErrors: number;
}

const DAY_MS = 86_400_000;

/**
 * CRON `billing-reconcile` (D16, F06, M8-03): conciliacion diaria con Mercado Pago, por si se perdio un webhook. Por
 * cada tenant con suscripcion confirma o pendiente pide al proveedor los pagos de su referencia (`sub:<id>`) de los ultimos
 * dias y los APLICA con la misma funcion que el webhook (`applyProviderPayment`): mismas reglas, misma idempotencia. Un pago
 * que el proveedor informa aprobado y la base no tiene se registra y activa; uno ya aplicado no cambia nada, asi que correrlo
 * dos veces (o con el cron caido varios dias) da el mismo resultado. NO inventa estados: solo lo que Mercado Pago informa.
 *
 * Aislamiento (D20): `system` solo LISTA los tenants; cada uno se lee en SU transaccion (`app.tenant_id`) para obtener su
 * suscripcion, se consulta al proveedor SIN transaccion abierta y cada pago se aplica por el camino del webhook (el tenant
 * sale de la suscripcion que identifica el id del proveedor). Un tenant que falla no frena a los demas. Sin datos personales
 * ni de tarjeta en ningun registro: solo conteos y el id del tenant.
 */
export async function reconcilePayments(
  deps: ReconcilePaymentsDeps,
  clock: Clock,
  options: { tenantIds?: readonly string[] } = {},
): Promise<ReconcilePaymentsSummary> {
  const { sequelize, provider, errorLog, logger } = deps;
  const summary: ReconcilePaymentsSummary = {
    tenants: 0,
    providerPayments: 0,
    repaired: 0,
    inSync: 0,
    unmatched: 0,
    alerts: 0,
    missingAtProvider: 0,
    tenantErrors: 0,
  };
  const payments = createPaymentsService({ sequelize, clock, provider, errorLog, logger });
  const since = new Date(clock.now().getTime() - (deps.lookbackDays ?? 40) * DAY_MS);

  const all = await withSystemContext(sequelize, async () => {
    const tenants = await TenantModel.findAll({
      attributes: ["id", "status"],
      order: [["id", "ASC"]],
    });
    // Un tenant purgado ya no cobra.
    return tenants.filter((tenant) => tenant.status !== "purged").map((tenant) => tenant.id);
  });
  const only = options.tenantIds ? new Set(options.tenantIds) : undefined;
  const tenantIds = only ? all.filter((id) => only.has(id)) : all;
  summary.tenants = tenantIds.length;

  for (const tenantId of tenantIds) {
    try {
      // 1. La suscripcion y los pagos de la base, en la transaccion del tenant.
      const known = await withTenantContext(sequelize, tenantId, async () => {
        const sub = await SubscriptionModel.findOne({
          where: { tenantId },
          attributes: ["id", "tenantId", "providerSubscriptionId", "pendingProviderSubscriptionId"],
        });
        // D43: los cobros unicos (`chg:`) de la ventana, TAMBIEN los `paid` y `waived`: un segundo pago aprobado sobre un cobro
        // ya cerrado (el link seguia abierto) queda retenido y alertado aunque su webhook se haya perdido.
        const charges = (
          await ChargeModel.findAll({
            where: { tenantId, status: ["pending", "expired", "canceled", "paid", "waived"] },
            attributes: ["id", "tenantId", "createdAt"],
          })
        ).filter((charge) => charge.createdAt >= since);
        const hasSubscription =
          !!sub && (!!sub.providerSubscriptionId || !!sub.pendingProviderSubscriptionId);
        if (!hasSubscription && charges.length === 0) return null;
        const rows = await PaymentModel.findAll({
          where: { tenantId },
          attributes: ["tenantId", "providerPaymentId", "createdAt"],
        });
        return {
          subscriptionId: hasSubscription ? sub!.id : null,
          chargeIds: charges.map((charge) => charge.id),
          paymentIds: new Set(
            rows.filter((row) => row.createdAt >= since).map((row) => row.providerPaymentId),
          ),
        };
      });
      if (known === null) continue;

      // 2. El proveedor, sin transaccion abierta.
      const remote: ProviderPayment[] = [];
      if (known.subscriptionId !== null) {
        remote.push(
          ...(await provider.searchPayments({
            externalReference: buildMercadoPagoExternalReference(known.subscriptionId),
            since,
          })),
        );
      }
      for (const chargeId of known.chargeIds) {
        remote.push(
          ...(await provider.searchPayments({
            externalReference: buildMercadoPagoChargeReference(chargeId),
            since,
          })),
        );
      }
      summary.providerPayments += remote.length;
      const remoteIds = new Set(
        remote.map((payment: ProviderPayment) => payment.providerPaymentId),
      );
      summary.missingAtProvider += [...known.paymentIds].filter((id) => !remoteIds.has(id)).length;

      // 3. Cada pago, por el camino del webhook (mismas reglas e idempotencia), en orden cronologico.
      for (const payment of remote) {
        const result = await payments.applyProviderPayment(payment);
        if (result.anomaly) summary.alerts += 1;
        if (result.outcome === "applied") summary.repaired += 1;
        else if (result.outcome === "duplicate") summary.inSync += 1;
        else summary.unmatched += 1;
      }
    } catch (error) {
      summary.tenantErrors += 1;
      logger?.error({ tenantId, error: sanitizeError(error) }, "billing-reconcile tenant failed");
      await errorLog?.recordError({
        source: "api",
        errorType: "BillingReconcileFailed",
        message:
          "La conciliacion de pagos con Mercado Pago fallo para una inmobiliaria: se reintenta en la proxima corrida",
        route: "worker:billing-reconcile",
        tenantId,
      });
    }
  }
  return summary;
}
