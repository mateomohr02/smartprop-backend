import {
  addDays,
  buildBillingNotices,
  buildBillingOverdue,
  comparePlans,
  toDayKey,
  type DayKey,
  type PlanSlug,
  BillingOverviewDtoSchema,
  BillingSubscriptionDtoSchema,
  ChargeListDtoSchema,
  PaymentListDtoSchema,
  PlanListDtoSchema,
  featuresFromSnapshot,
  isComplimentaryTenant,
  toBillingAccessDto,
  type BillingOverviewDto,
  type BillingSubscriptionDto,
  type ChargeDto,
  type ChargeListDto,
  type PaymentDto,
  type PlanPriceDto,
  type SetupInfoDto,
  type PaymentListDto,
  type PaymentListQuery,
  type PlanListDto,
} from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import type { PaymentModel } from "../../db/models/payment.model.js";
import type { PlanModel } from "../../db/models/plan.model.js";
import { ChargeModel } from "../../db/models/charge.model.js";
import { createPlanPriceRepository } from "../../db/repositories/plan-price.repository.js";
import { createPaymentListRepository } from "../../db/repositories/payment-list.repository.js";
import { SubscriptionModel } from "../../db/models/subscription.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { createPlanRepository } from "../../db/repositories/plan.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { notFound, validationError } from "../../shared/http/errors.js";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { chargesWithPendingPayment, planSlugById, toChargeDto } from "./billing.charges.js";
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
  const planPrices = createPlanPriceRepository();

  /** Precios por ciclo de cada plan (D43.4), listos para el DTO. */
  async function pricesByPlan(planIds: readonly string[]): Promise<Map<string, PlanPriceDto[]>> {
    const out = new Map<string, PlanPriceDto[]>();
    for (const row of await planPrices.listForPlans(planIds)) {
      const list = out.get(row.planId) ?? [];
      list.push({ billingCycle: row.billingCycle, amount: row.amount, currency: row.currency });
      out.set(row.planId, list);
    }
    return out;
  }

  /** Cobros del tenant, el mas nuevo primero, como DTO (el link solo sale si el cobro esta pendiente Y vigente). */
  async function chargeDtos(allPlans: readonly PlanModel[]): Promise<ChargeDto[]> {
    const tenantId = requireTenantId();
    const rows = await ChargeModel.findAll({
      where: { tenantId },
      order: [["createdAt", "DESC"]],
      transaction: requireContext().transaction,
    });
    const slugs = planSlugById(allPlans);
    const now = clock.now();
    const inProgress = await chargesWithPendingPayment(
      tenantId,
      rows.filter((row) => row.status === "pending").map((row) => row.id),
    );
    return rows.flatMap((row) => {
      const slug = slugs.get(row.planId);
      return slug ? [toChargeDto(row, slug, now, inProgress.has(row.id))] : [];
    });
  }

  /** Estado de la configuracion (D43.3): pagada o bonificada, con un link pendiente, o todavia sin link. */
  function setupInfo(charges: readonly ChargeDto[]): SetupInfoDto {
    const setups = charges.filter((charge) => charge.kind === "setup");
    const closed = setups.find((charge) => charge.status === "paid" || charge.status === "waived");
    if (closed) return { status: closed.status === "paid" ? "paid" : "waived", charge: closed };
    const pending = setups.find((charge) => charge.status === "pending");
    if (pending) return { status: "pending", charge: pending };
    return { status: "required" };
  }

  return {
    /**
     * Estado de cobro para P8 (D45), siempre 200: dice si la inmobiliaria esta BONIFICADA (con la marca del superadmin, `active`
     * y sin suscripcion confirmada con Mercado Pago) y, si lo esta, el plan de su `Subscription` si esta habilita features (null si no). Nunca montos ni ids
     * del proveedor. Solo lee el tenant del contexto; no cambia `GET /billing/subscription` ni abre ninguna ruta de cobro.
     */
    async overview(): Promise<BillingOverviewDto> {
      const tenantId = requireTenantId();
      const { transaction } = requireContext();
      const tenant = await TenantModel.findOne({
        where: { id: tenantId },
        attributes: ["id", "status", "complimentaryReason"],
        transaction,
      });
      if (!tenant) throw notFound();
      const sub = await SubscriptionModel.findOne({ where: { tenantId }, transaction });
      // Un cobro por pagar (p. ej. el link de la configuracion que genero el superadmin): P8 no lo esconde.
      const pendingCharge = await ChargeModel.findOne({
        where: { tenantId, status: "pending" },
        attributes: ["id", "tenantId"],
        transaction,
      });
      const complimentary = isComplimentaryTenant({
        tenantStatus: tenant.status,
        // D45.2: sin la marca que pone el superadmin nunca es bonificada, aunque este `active` sin suscripcion.
        marked: tenant.complimentaryReason !== null,
        hasPendingCharge: pendingCharge !== null,
        subscription: sub
          ? {
              providerSubscriptionId: sub.providerSubscriptionId,
              pendingProviderSubscriptionId: sub.pendingProviderSubscriptionId,
              pendingPlanId: sub.pendingPlanId,
            }
          : null,
      });
      // El plan solo se muestra si la suscripcion habilita features: un plan elegido y nunca pagado (alta cancelada) no.
      const current =
        complimentary && sub && featuresFromSnapshot(sub.featuresSnapshot).length > 0
          ? await plans.findById(sub.planId)
          : null;
      return BillingOverviewDtoSchema.parse({
        complimentary,
        plan: current ? { slug: current.slug, name: current.name } : null,
      });
    },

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
      let pendingBillingCycle: BillingSubscriptionDto["billingCycle"] | null = null;
      if (sub.pendingPlanId && periodEnd) {
        const pending = all.find((plan) => plan.id === sub.pendingPlanId);
        const first = addDays(periodEnd, 1);
        const cycle = sub.pendingBillingCycle ?? sub.billingCycle;
        // Programado = rige al fin del periodo pagado: un downgrade (D24) o un cambio de periodo (D43.5).
        if (
          pending &&
          (comparePlans(pending.slug, current.slug) < 0 || cycle !== sub.billingCycle) &&
          first > toDayKey(clock.now(), tenant.timezone)
        ) {
          pendingPlanSlug = pending.slug;
          pendingStartsAt = first;
          pendingBillingCycle = cycle;
        }
      }
      const priceMap = await pricesByPlan(all.map((plan) => plan.id));
      const charges = await chargeDtos(all);
      const charging = tenant.status === "active" || tenant.status === "provisioning";
      const noAutomaticCharge =
        sub.pendingProviderSubscriptionId === null &&
        sub.supersededProviderSubscriptionId !== null &&
        sub.supersededProviderSubscriptionId === sub.providerSubscriptionId;
      const dto: BillingSubscriptionDto = {
        plan: toPlanDtoFromRow(current, priceMap.get(current.id)),
        status: sub.status,
        tenantStatus: tenant.status,
        access: toBillingAccessDto(tenant.status),
        price,
        billingCycle: sub.billingCycle,
        paymentProvider: sub.paymentProvider,
        currentPeriodEnd: periodEnd,
        // Sin ninguna preaprobacion activa (la vigente la cancelo la API al autorizarse un cambio programado y despues se cancelo el
        // cambio) no habra cobro automatico: no se promete un proximo cobro; al vencer el periodo rige la mora (D43.7) y se regulariza.
        nextCharge:
          periodEnd && charging && !noAutomaticCharge
            ? { day: addDays(periodEnd, 1), price }
            : null,
        overdue: buildBillingOverdue({
          status: tenant.status,
          currentPeriodEnd: periodEnd,
          now: clock.now(),
          timezone: tenant.timezone,
        }),
        notices: buildBillingNotices({ status: tenant.status, currentPeriodEnd: periodEnd }),
        availablePlans: all
          .filter((plan) => plan.isSellable && plan.slug !== current.slug)
          .map((plan) => toPlanDtoFromRow(plan, priceMap.get(plan.id))),
        timezone: tenant.timezone,
        pendingPlanSlug,
        pendingStartsAt,
        pendingBillingCycle,
        setup: setupInfo(charges),
        // Prorrateos en curso (D43.5): pendientes, con su link mientras no venza.
        pendingCharges: charges.filter(
          (charge) => charge.kind === "proration" && charge.status === "pending",
        ),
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

    /**
     * Catalogo de planes con su precio mensual, sus precios por ciclo (D43.4), el arancel de configuracion (D43.2) y si se
     * venden (los de Pro y Full son "proximamente").
     */
    async plans(): Promise<PlanListDto> {
      const all = await plans.listAll();
      const priceMap = await pricesByPlan(all.map((plan) => plan.id));
      return PlanListDtoSchema.parse({
        items: all.map((plan) => toPlanDtoFromRow(plan, priceMap.get(plan.id))),
      });
    },

    /**
     * Cobros del tenant (configuracion y prorrateos), el mas nuevo primero. Es lo que muestra P8 mientras todavia no hay
     * suscripcion (`GET /billing/subscription` es 404): ahi esta el link de la configuracion y su estado.
     */
    async charges(): Promise<ChargeListDto> {
      return ChargeListDtoSchema.parse({ items: await chargeDtos(await plans.listAll()) });
    },
  };
}

export type BillingPanelService = ReturnType<typeof createBillingPanelService>;
