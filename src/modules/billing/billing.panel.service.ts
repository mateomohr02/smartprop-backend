import {
  addDays,
  buildBillingNotices,
  buildBillingOverdue,
  comparePlans,
  toDayKey,
  type DayKey,
  type PlanSlug,
  BillingSubscriptionDtoSchema,
  PaymentListDtoSchema,
  PlanListDtoSchema,
  toBillingAccessDto,
  type BillingSubscriptionDto,
  type PaymentDto,
  type PaymentListDto,
  type PaymentListQuery,
  type PlanListDto,
} from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import type { PaymentModel } from "../../db/models/payment.model.js";
import { createPaymentListRepository } from "../../db/repositories/payment-list.repository.js";
import { SubscriptionModel } from "../../db/models/subscription.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { createPlanRepository } from "../../db/repositories/plan.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { notFound, validationError } from "../../shared/http/errors.js";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { toPlanDtoFromRow } from "./billing.plans.js";

/** Tope de pagina del historial de pagos: acota el OFFSET (mismo valor que leads, publicaciones y notas). */
export const MAX_PAYMENT_LIST_PAGE = 1000;

/** Fila de pago -> DTO del historial de P8: sin ids internos del proveedor mas alla de la referencia de la operacion. */
export function toPaymentDto(
  row: Pick<
    PaymentModel,
    "id" | "status" | "amount" | "currency" | "providerPaymentId" | "paidAt" | "createdAt"
  >,
): PaymentDto {
  return {
    id: row.id,
    status: row.status,
    price: { amount: row.amount, currency: row.currency },
    reference: row.providerPaymentId,
    paidAt: row.paidAt ? row.paidAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface BillingPanelServiceDeps {
  clock: Clock;
  /** Conexion del rol `app`: el historial de pagos filtra y ordena en SQL (D40). */
  sequelize: Sequelize;
}

/**
 * Pantalla de suscripcion del panel (P8, UC-12): estado, historial de pagos y planes. Lecturas de UN tenant (el del
 * contexto del request); un recurso ajeno no existe para el: RLS + el guard del ORM. Las respuestas se validan contra los
 * schemas de `packages/shared` antes de salir (el contrato lo cumple el codigo, no la buena fe).
 */
export function createBillingPanelService(deps: BillingPanelServiceDeps) {
  const { clock } = deps;
  const plans = createPlanRepository();
  const paymentList = createPaymentListRepository(deps.sequelize);

  return {
    /**
     * Estado de la suscripcion. 404 si el tenant no tiene una confirmada (piloto sin suscripcion o alta todavia sin
     * pagar): el panel muestra los planes (`GET /billing/plans`) para contratar.
     */
    async subscription(): Promise<BillingSubscriptionDto> {
      const tenantId = requireTenantId();
      const { transaction } = requireContext();
      const sub = await SubscriptionModel.findOne({ where: { tenantId }, transaction });
      if (!sub || sub.providerSubscriptionId === null) throw notFound();
      const tenant = await TenantModel.findOne({
        where: { id: tenantId },
        attributes: ["id", "status", "timezone"],
        transaction,
      });
      if (!tenant) throw notFound();
      const current = await plans.findById(sub.planId);
      if (!current) throw notFound();
      const all = await plans.listAll();

      const price = { amount: sub.priceSnapshot, currency: sub.currency };
      const periodEnd = sub.currentPeriodEnd;
      // Cambio PROGRAMADO (D24): un downgrade pendiente que rige el dia siguiente al fin del periodo pagado. Un cambio pendiente
      // que cobra ya (upgrade, o cualquier cambio con la suscripcion vencida) no esta programado: va en null.
      let pendingPlanSlug: PlanSlug | null = null;
      let pendingStartsAt: DayKey | null = null;
      if (sub.pendingPlanId && periodEnd) {
        const pending = all.find((plan) => plan.id === sub.pendingPlanId);
        const first = addDays(periodEnd, 1);
        if (
          pending &&
          comparePlans(pending.slug, current.slug) < 0 &&
          first > toDayKey(clock.now(), tenant.timezone)
        ) {
          pendingPlanSlug = pending.slug;
          pendingStartsAt = first;
        }
      }
      const charging = tenant.status === "active" || tenant.status === "provisioning";
      const dto: BillingSubscriptionDto = {
        plan: toPlanDtoFromRow(current),
        status: sub.status,
        tenantStatus: tenant.status,
        access: toBillingAccessDto(tenant.status),
        price,
        billingCycle: sub.billingCycle,
        paymentProvider: sub.paymentProvider,
        currentPeriodEnd: periodEnd,
        nextCharge: periodEnd && charging ? { day: addDays(periodEnd, 1), price } : null,
        overdue: buildBillingOverdue({
          status: tenant.status,
          currentPeriodEnd: periodEnd,
          now: clock.now(),
          timezone: tenant.timezone,
        }),
        notices: buildBillingNotices({ status: tenant.status, currentPeriodEnd: periodEnd }),
        availablePlans: all
          .filter((plan) => plan.isSellable && plan.slug !== current.slug)
          .map(toPlanDtoFromRow),
        timezone: tenant.timezone,
        pendingPlanSlug,
        pendingStartsAt,
      };
      return BillingSubscriptionDtoSchema.parse(dto);
    },

    /** Historial de pagos del tenant, paginado (mas nuevo primero por defecto). */
    async payments(query: PaymentListQuery): Promise<PaymentListDto> {
      if (query.page > MAX_PAYMENT_LIST_PAGE) {
        throw validationError([
          { field: "page", message: `La página no puede superar ${String(MAX_PAYMENT_LIST_PAGE)}` },
        ]);
      }
      const { transaction } = requireContext();
      const tenant = await TenantModel.findOne({
        where: { id: requireTenantId() },
        attributes: ["id", "timezone"],
        transaction,
      });
      if (!tenant) throw notFound();
      // D40: orden y filtros por columna en SQL (lista blanca propia); sin `sort` rige `order` sobre `createdAt`.
      const { rows, total } = await paymentList.list({
        sorts: query.sorts,
        filters: query.filters,
        timeZone: tenant.timezone,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      return PaymentListDtoSchema.parse({
        items: rows.map(toPaymentDto),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      });
    },

    /** Catalogo de planes con su precio y si se venden (los de Pro y Full son "proximamente"). */
    async plans(): Promise<PlanListDto> {
      const all = await plans.listAll();
      return PlanListDtoSchema.parse({ items: all.map(toPlanDtoFromRow) });
    },
  };
}

export type BillingPanelService = ReturnType<typeof createBillingPanelService>;
