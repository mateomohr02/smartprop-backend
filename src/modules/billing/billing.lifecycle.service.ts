import {
  BILLING_EMAIL_FOR_EVENT,
  billingEmailIdempotencyKey,
  daysSinceOverdue,
  evaluateLifecycleByTime,
  overdueSchedule,
  subscriptionStatusFor,
  toDayKey,
  type BillingEmailPayload,
  type DayKey,
  type TenantStatus,
} from "@smartprop/shared";
import { Op, type Sequelize } from "sequelize";
import { DataExportModel } from "../../db/models/data-export.model.js";
import { SubscriptionModel } from "../../db/models/subscription.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { createTenantStatusRepository } from "../../db/repositories/tenant-status.repository.js";
import { exportKeyFor, type ExportStorage } from "../../integrations/export-storage/index.js";
import type { Clock } from "../../shared/clock/index.js";
import { enqueue } from "../../shared/outbox/index.js";
import { requireContext, withTenantContext } from "../../shared/tenancy/index.js";

/** D25: un pedido `requested` o `processing` que lleva mas de esto sin avanzar se da por colgado. */
export const STALE_EXPORT_MS = 24 * 3_600_000;

export interface LifecycleServiceDeps {
  sequelize: Sequelize;
  clock: Clock;
}

export interface TenantToEvaluate {
  id: string;
  status: TenantStatus;
  timezone: string;
}

/**
 * Ciclo de vida del tenant por suscripcion (L11, D11, D24), con el reloj inyectado. Funciones por TENANT: quien las llama
 * (el cron `billing-lifecycle`) usa `system` solo para LISTAR y hace UNA transaccion por tenant.
 *
 *  - `runForTenant`: aplica TODOS los plazos vencidos de `evaluateLifecycleByTime` en orden (si el job estuvo caido varios
 *    dias: `past_due -> blocked -> site_suspended`, sin saltear ninguno). Los dias se cuentan desde el dia 0 (el siguiente al
 *    fin del periodo pagado): bloqueo a los 7, suspension del sitio a los 15, baja a los 30 y purga a los 180 (D24).
 *    Por cada paso: (1) transaccion del tenant: `Subscription.status` y el aviso por outbox (idempotente por ciclo y
 *    plantilla); (2) `system`: `Tenant.status`, solo si sigue en el estado de origen. Si cae entre (1) y (2), la proxima
 *    corrida repite ambos pasos sin duplicar el aviso. Si el estado cambio (un pago lo reactivo), el resto de los pasos se
 *    abandona.
 *  - `noticePastDueIfOverdue` / `noticeReactivated`: avisos que dispara un pago (rechazado, reactivacion).
 *  - `expireExports`: borra del almacen los archivos de exportacion vencidos (7 dias) y marca el pedido `expired`.
 * La purga (`canceled -> purged`) cambia el estado; la anonimizacion irreversible de los datos personales NO se hace aca.
 */
export function createLifecycleService(deps: LifecycleServiceDeps) {
  const { sequelize, clock } = deps;
  const tenantStatus = createTenantStatusRepository(sequelize);

  async function enqueueNotice(payload: BillingEmailPayload, cycle: DayKey): Promise<void> {
    await enqueue(
      {
        type: "email",
        idempotencyKey: billingEmailIdempotencyKey(payload, cycle),
        payload,
      },
      clock,
    );
  }

  return {
    async runForTenant(tenant: TenantToEvaluate): Promise<{ steps: number }> {
      const sub = await withTenantContext(sequelize, tenant.id, () =>
        SubscriptionModel.findOne({
          where: { tenantId: tenant.id },
          attributes: ["id", "tenantId", "currentPeriodEnd"],
          transaction: requireContext().transaction,
        }),
      );
      if (!sub) return { steps: 0 };
      const plan = evaluateLifecycleByTime({
        status: tenant.status,
        currentPeriodEnd: sub.currentPeriodEnd,
        now: clock.now(),
        timezone: tenant.timezone,
      });
      if (plan.steps.length === 0 || sub.currentPeriodEnd === null) return { steps: 0 };
      const cycle = overdueSchedule(sub.currentPeriodEnd).overdueSince;

      let applied = 0;
      for (const step of plan.steps) {
        const proceed = await withTenantContext(sequelize, tenant.id, async () => {
          const { transaction } = requireContext();
          // La suscripcion se relee BLOQUEADA (`FOR UPDATE`): un pago que la reactiva se serializa con este paso (el pago toma
          // el mismo bloqueo). Si entre la lectura inicial y ahora el periodo o el estado cambiaron, el paso se abandona.
          const locked = await SubscriptionModel.findOne({
            where: { tenantId: tenant.id, id: sub.id },
            attributes: ["id", "tenantId", "status", "currentPeriodEnd"],
            lock: transaction.LOCK.UPDATE,
            transaction,
          });
          if (!locked || locked.currentPeriodEnd !== sub.currentPeriodEnd) return false;
          // UPDATE condicional: periodo y estado sin cambios desde la lectura bloqueada.
          const [updated] = await SubscriptionModel.update(
            { status: subscriptionStatusFor(step.to) },
            {
              where: {
                tenantId: tenant.id,
                id: sub.id,
                status: locked.status,
                currentPeriodEnd: sub.currentPeriodEnd,
              },
              transaction,
            },
          );
          if (updated === 0) return false;
          const template = BILLING_EMAIL_FOR_EVENT[step.event];
          if (template) await enqueueNotice({ template, subscriptionId: sub.id }, cycle);
          return true;
        });
        if (!proceed) break;
        const changed = await tenantStatus.transition(tenant.id, (current) =>
          current.status === step.from ? step.to : null,
        );
        if (changed === null) break;
        applied += 1;
      }
      return { steps: applied };
    },

    /** Pago rechazado con la suscripcion ya vencida: aviso de cobro fallido (una vez por ciclo de impago). */
    async noticePastDueIfOverdue(tenantId: string): Promise<boolean> {
      return withTenantContext(sequelize, tenantId, async () => {
        const { transaction } = requireContext();
        const tenant = await TenantModel.findOne({
          where: { id: tenantId },
          attributes: ["id", "status", "timezone"],
          transaction,
        });
        const sub = await SubscriptionModel.findOne({
          where: { tenantId },
          attributes: ["id", "tenantId", "currentPeriodEnd"],
          transaction,
        });
        if (!tenant || !sub || sub.currentPeriodEnd === null) return false;
        if (tenant.status === "canceled" || tenant.status === "purged") return false;
        if (daysSinceOverdue(sub.currentPeriodEnd, clock.now(), tenant.timezone) < 0) return false;
        await enqueueNotice(
          { template: "subscription_past_due", subscriptionId: sub.id },
          overdueSchedule(sub.currentPeriodEnd).overdueSince,
        );
        return true;
      });
    },

    /** Aviso de reactivacion: uno por dia de calendario del tenant. */
    async noticeReactivated(tenantId: string): Promise<void> {
      await withTenantContext(sequelize, tenantId, async () => {
        const { transaction } = requireContext();
        const tenant = await TenantModel.findOne({
          where: { id: tenantId },
          attributes: ["id", "timezone"],
          transaction,
        });
        const sub = await SubscriptionModel.findOne({
          where: { tenantId },
          attributes: ["id", "tenantId"],
          transaction,
        });
        if (!tenant || !sub) return;
        await enqueueNotice(
          { template: "subscription_reactivated", subscriptionId: sub.id },
          toDayKey(clock.now(), tenant.timezone),
        );
      });
    },

    /** Exportaciones listas cuyo archivo ya vencio: se borra del almacen y el pedido pasa a `expired`. */
    async expireExports(tenantId: string, storage: ExportStorage): Promise<number> {
      const due = await withTenantContext(sequelize, tenantId, async () => {
        const rows = await DataExportModel.findAll({
          where: { tenantId, status: "ready" },
          transaction: requireContext().transaction,
        });
        return rows
          .filter(
            (row) => row.expiresAt !== null && row.expiresAt.getTime() <= clock.now().getTime(),
          )
          .map((row) => ({ id: row.id, key: row.storageKey }));
      });
      let expired = 0;
      for (const item of due) {
        // Primero el archivo: si el borrado falla, el pedido sigue `ready` y la proxima corrida lo reintenta.
        if (item.key) await storage.delete(item.key);
        await withTenantContext(sequelize, tenantId, async () => {
          await DataExportModel.update(
            { status: "expired" },
            {
              where: { tenantId, id: item.id, status: "ready" },
              transaction: requireContext().transaction,
            },
          );
        });
        expired += 1;
      }
      return expired;
    },

    /**
     * D25: pedidos `failed` y pedidos colgados (`requested`/`processing` hace mas de 24 h) pasan a `failed` y se borra del
     * almacen el archivo de su clave deterministica (una subida a medias pudo dejarlo). `fileDeletedAt` marca el borrado
     * confirmado: si el borrado falla, el pedido sigue pendiente y la proxima corrida lo reintenta.
     */
    async cleanupFailedExports(tenantId: string, storage: ExportStorage): Promise<number> {
      const now = clock.now();
      const due = await withTenantContext(sequelize, tenantId, async () => {
        const { transaction } = requireContext();
        await DataExportModel.update(
          { status: "failed" },
          {
            where: {
              tenantId,
              status: { [Op.in]: ["requested", "processing"] },
              requestedAt: { [Op.lt]: new Date(now.getTime() - STALE_EXPORT_MS) },
            },
            transaction,
          },
        );
        const rows = await DataExportModel.findAll({
          where: { tenantId, status: "failed", fileDeletedAt: null },
          attributes: ["id", "tenantId"],
          transaction,
        });
        return rows.map((row) => row.id);
      });
      let cleaned = 0;
      for (const id of due) {
        // Primero el archivo: si falla, `fileDeletedAt` sigue nulo y se reintenta.
        await storage.delete(exportKeyFor(tenantId, id));
        await withTenantContext(sequelize, tenantId, async () => {
          await DataExportModel.update(
            { fileDeletedAt: now },
            {
              where: { tenantId, id, status: "failed", fileDeletedAt: null },
              transaction: requireContext().transaction,
            },
          );
        });
        cleaned += 1;
      }
      return cleaned;
    },
  };
}

export type LifecycleService = ReturnType<typeof createLifecycleService>;
