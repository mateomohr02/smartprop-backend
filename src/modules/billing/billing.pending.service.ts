import {
  buildMercadoPagoChargeReference,
  buildMercadoPagoExternalReference,
  type ProviderSubscription,
} from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { ChargeModel } from "../../db/models/charge.model.js";
import { SubscriptionModel } from "../../db/models/subscription.model.js";
import { createSubscriptionLookupRepository } from "../../db/repositories/subscription-lookup.repository.js";
import type { MercadoPagoClient } from "../../integrations/mercadopago/index.js";
import type { Clock } from "../../shared/clock/index.js";
import type { ErrorRecorder } from "../../shared/errorlog/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { requireContext, withTenantContext } from "../../shared/tenancy/index.js";
import { expireChargePreference } from "./billing.charges.js";
import type { BillingConfig } from "./billing.config.js";
import type { PaymentsService } from "./billing.payments.service.js";

export interface PendingServiceDeps {
  sequelize: Sequelize;
  clock: Clock;
  provider: MercadoPagoClient;
  payments: Pick<PaymentsService, "applyProviderPayment" | "syncProviderAmount">;
  config: Pick<BillingConfig, "pendingPaymentGraceDays" | "reconcileLookbackDays">;
  errorLog?: ErrorRecorder | undefined;
  logger?: RunnerLogger | undefined;
}

export interface PendingTenantSummary {
  /** Cobros pendientes que se consultaron. */
  charges: number;
  /** Pagos que la consulta aplico o registro como estado nuevo (un webhook perdido o una aprobacion demorada). */
  applied: number;
  /** Cobros que vencieron (y cuyo link se vencio en Mercado Pago). */
  expired: number;
  /** Preaprobaciones pendientes que Mercado Pago ya cancelo y se descartaron. */
  preapprovalsCleared: number;
}

const DAY_MS = 86_400_000;

/**
 * Trabajo por TENANT de lo que esta pendiente en Mercado Pago (D43.6, D43.7): lo llama el cron `billing-pending-poll` (una
 * transaccion por tenant, D20) y el webhook de preaprobaciones. Mercado Pago se consulta SIN transaccion abierta.
 *  1. Cobros `pending`: busca sus pagos por `chg:<id>` y los aplica con el MISMO nucleo que el webhook (`applyProviderPayment`):
 *     asi una aprobacion demorada (ticket offline) se aplica aunque el webhook nunca llegue. Un cobro con el vencimiento pasado
 *     se cierra (`expired`) y su link se vence en Mercado Pago, salvo que tenga un pago `pending` en el proveedor (un ticket ya
 *     emitido): espera hasta `pendingPaymentGraceDays` despues del vencimiento.
 *  2. Preaprobacion pendiente (alta, regularizacion o cambio programado): si Mercado Pago la dio de baja se descarta el cambio
 *     pendiente (el panel vuelve a ofrecer contratar); si esta autorizada, busca el pago de su suscripcion y lo aplica.
 *  3. Monto de la preaprobacion tras un upgrade (`providerAmountTarget`): lo reintenta hasta lograrlo.
 * Todo es idempotente: correrlo dos veces da lo mismo. Sin datos personales en ningun registro.
 */
export function createPendingService(deps: PendingServiceDeps) {
  const { sequelize, clock, provider, payments, config, errorLog, logger } = deps;
  const lookup = createSubscriptionLookupRepository(sequelize);

  async function clearPending(tenantId: string, subscriptionId: string, providerId: string) {
    return withTenantContext(sequelize, tenantId, async () => {
      const [updated] = await SubscriptionModel.update(
        {
          pendingPlanId: null,
          pendingProviderSubscriptionId: null,
          pendingPriceSnapshot: null,
          pendingBillingCycle: null,
        },
        {
          // Condicional: solo si sigue siendo ESA preaprobacion pendiente (un checkout nuevo no se pisa).
          where: { tenantId, id: subscriptionId, pendingProviderSubscriptionId: providerId },
          transaction: requireContext().transaction,
        },
      );
      return updated > 0;
    });
  }

  return {
    async pollTenant(tenantId: string): Promise<PendingTenantSummary> {
      const summary: PendingTenantSummary = {
        charges: 0,
        applied: 0,
        expired: 0,
        preapprovalsCleared: 0,
      };
      const now = clock.now();

      // 1. Lo pendiente de este tenant (transaccion propia, solo lectura).
      const state = await withTenantContext(sequelize, tenantId, async () => {
        const { transaction } = requireContext();
        const charges = await ChargeModel.findAll({
          where: { tenantId, status: "pending" },
          attributes: ["id", "tenantId", "expiresAt", "providerPreferenceId", "createdAt"],
          transaction,
        });
        const sub = await SubscriptionModel.findOne({
          where: { tenantId },
          attributes: ["id", "tenantId", "pendingProviderSubscriptionId"],
          transaction,
        });
        return {
          charges: charges.map((row) => ({
            id: row.id,
            expiresAt: row.expiresAt,
            providerPreferenceId: row.providerPreferenceId,
            createdAt: row.createdAt,
          })),
          subscriptionId: sub?.id ?? null,
          pendingProviderId: sub?.pendingProviderSubscriptionId ?? null,
        };
      });

      // 2. Cobros pendientes: sus pagos (sin transaccion abierta) y, si corresponde, su vencimiento.
      for (const charge of state.charges) {
        summary.charges += 1;
        const found = await provider.searchPayments({
          externalReference: buildMercadoPagoChargeReference(charge.id),
          since: new Date(charge.createdAt.getTime() - DAY_MS),
        });
        for (const payment of found) {
          const result = await payments.applyProviderPayment(payment);
          if (result.outcome === "applied") summary.applied += 1;
        }
        if (charge.expiresAt === null || charge.expiresAt.getTime() > now.getTime()) continue;
        const waiting =
          found.some((payment) => payment.status === "pending") &&
          now.getTime() < charge.expiresAt.getTime() + config.pendingPaymentGraceDays * DAY_MS;
        if (waiting) continue;
        const closed = await withTenantContext(sequelize, tenantId, async () => {
          // Condicional: si un pago lo cerro entre la consulta y ahora, no se toca.
          const [updated] = await ChargeModel.update(
            { status: "expired" },
            {
              where: { tenantId, id: charge.id, status: "pending" },
              transaction: requireContext().transaction,
            },
          );
          return updated > 0;
        });
        if (closed) {
          summary.expired += 1;
          await expireChargePreference({ provider, clock, logger }, charge.providerPreferenceId);
        }
      }

      // 3. Preaprobacion pendiente.
      if (state.pendingProviderId && state.subscriptionId) {
        const remote = await provider.getSubscription(state.pendingProviderId);
        if (remote === null || remote.status === "cancelled") {
          if (await clearPending(tenantId, state.subscriptionId, state.pendingProviderId)) {
            summary.preapprovalsCleared += 1;
          }
        } else if (remote.status === "authorized") {
          const since = new Date(now.getTime() - config.reconcileLookbackDays * DAY_MS);
          const found = await provider.searchPayments({
            externalReference: buildMercadoPagoExternalReference(state.subscriptionId),
            since,
          });
          for (const payment of found) {
            const result = await payments.applyProviderPayment(payment);
            if (result.outcome === "applied") summary.applied += 1;
          }
        }
      }

      // 4. Monto de la preaprobacion tras un upgrade.
      await payments.syncProviderAmount(tenantId);
      return summary;
    },

    /**
     * Webhook `subscription_preapproval` (D43.7): el estado lo da Mercado Pago, no el cuerpo. Una preaprobacion `cancelled`:
     *  - la PENDIENTE: se descarta el cambio pendiente;
     *  - la VIGENTE (la dio de baja Mercado Pago tras 3 cuotas rechazadas, o el usuario): se marca `providerCancelledAt` y se avisa
     *    al equipo. NO cambia `Tenant.status`: la suscripcion sigue su ciclo por tiempo (D24.3) y el dueño regulariza con un
     *    checkout nuevo (cualquier plan y ciclo, D24.6).
     * Una `authorized` que estaba marcada cancelada la desmarca. Una referencia que no es la de esa suscripcion no se aplica.
     */
    async handlePreapproval(
      remote: ProviderSubscription,
    ): Promise<"ignored" | "cleared" | "marked" | "unmarked"> {
      const ref = await lookup.findByProviderSubscriptionId(remote.providerSubscriptionId);
      if (ref === null || ref === "ambiguous") return "ignored";
      if (remote.externalReference !== buildMercadoPagoExternalReference(ref.subscriptionId)) {
        logger?.warn(
          {},
          "billing: una preaprobacion no coincide con la suscripcion que la identifica",
        );
        return "ignored";
      }
      const providerId = remote.providerSubscriptionId;
      const outcome = await withTenantContext(sequelize, ref.tenantId, async () => {
        const { transaction } = requireContext();
        const sub = await SubscriptionModel.findOne({
          where: { tenantId: ref.tenantId, id: ref.subscriptionId },
          lock: transaction.LOCK.UPDATE,
          transaction,
        });
        if (!sub) return "ignored" as const;
        if (remote.status === "cancelled") {
          if (sub.pendingProviderSubscriptionId === providerId) {
            sub.pendingPlanId = null;
            sub.pendingProviderSubscriptionId = null;
            sub.pendingPriceSnapshot = null;
            sub.pendingBillingCycle = null;
            await sub.save({ transaction });
            return "cleared" as const;
          }
          if (sub.providerSubscriptionId === providerId && sub.providerCancelledAt === null) {
            sub.providerCancelledAt = clock.now();
            await sub.save({ transaction });
            return "marked" as const;
          }
          return "ignored" as const;
        }
        if (
          remote.status === "authorized" &&
          sub.providerSubscriptionId === providerId &&
          sub.providerCancelledAt !== null
        ) {
          sub.providerCancelledAt = null;
          await sub.save({ transaction });
          return "unmarked" as const;
        }
        return "ignored" as const;
      });
      if (outcome === "marked") {
        await errorLog?.recordError({
          source: "api",
          errorType: "BillingProviderSubscriptionCancelled",
          message:
            "Mercado Pago dio de baja la preaprobacion vigente de una inmobiliaria: la suscripcion sigue su ciclo por tiempo y el dueño debe regularizar",
          route: "billing:preapproval-webhook",
          tenantId: ref.tenantId,
        });
      }
      return outcome;
    },
  };
}

export type PendingService = ReturnType<typeof createPendingService>;
