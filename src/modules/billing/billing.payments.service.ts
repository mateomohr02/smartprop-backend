import {
  addDays,
  addMonthsToDay,
  BILLING_CYCLE_MONTHS,
  checkReactivation,
  comparePlans,
  daysSinceOverdue,
  lifecycleEventForPayment,
  paymentApplyIdempotencyKey,
  parseMercadoPagoAnyReference,
  parseMercadoPagoExternalReference,
  toDayKey,
  type BillingCycle,
  type DayKey,
  type ProviderPayment,
} from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { ChargeModel } from "../../db/models/charge.model.js";
import { PaymentModel } from "../../db/models/payment.model.js";
import { PlanModel } from "../../db/models/plan.model.js";
import { SubscriptionModel } from "../../db/models/subscription.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { createChargeLookupRepository } from "../../db/repositories/charge-lookup.repository.js";
import { createSubscriptionLookupRepository } from "../../db/repositories/subscription-lookup.repository.js";
import { createTenantStatusRepository } from "../../db/repositories/tenant-status.repository.js";
import type { MercadoPagoClient } from "../../integrations/mercadopago/index.js";
import {
  MercadoPagoRejectedError,
  MercadoPagoUnavailableError,
} from "../../integrations/mercadopago/index.js";
import type { Clock } from "../../shared/clock/index.js";
import type { ErrorRecorder } from "../../shared/errorlog/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import {
  requireContext,
  withPaymentWriterContext,
  withTenantContext,
} from "../../shared/tenancy/index.js";
import { expireChargePreference } from "./billing.charges.js";
import { createLifecycleService } from "./billing.lifecycle.service.js";
import { AMOUNT_SYNC_STALE_HOURS, PROVIDER_AMOUNT_PREVIOUS_MAX_DAYS } from "./billing.config.js";
import {
  acceptablePreviousAmounts,
  clearProviderAmountSync,
  markProviderAmountSync,
  subscriptionFieldsFor,
} from "./billing.plans.js";

/**
 * Aplicacion de un pago de Mercado Pago ya CONSULTADO a su API (SEC-03, FUN-10, D24). Es el nucleo comun del webhook y
 * de la conciliacion diaria: los dos llaman a `applyProviderPayment` con un `ProviderPayment` que viene de la API de
 * Mercado Pago (nunca del cuerpo del webhook), asi las reglas son una sola.
 *
 * Reglas:
 *  1. El tenant sale de la suscripcion que identifica el id del proveedor (lectura puntual de `system`, D24) y se
 *     CRUZA con la referencia externa del pago (`sub:<subscriptionId>`): si no coinciden, no se aplica nada.
 *  2. Todo lo que cambia datos corre en UNA transaccion del tenant (`SET LOCAL app.tenant_id` + RLS) con la
 *     suscripcion bloqueada (`FOR UPDATE`): dos notificaciones del mismo pago no se pisan.
 *  3. Idempotencia: `Payment` es unico por (proveedor, pago) y guarda la clave del ultimo estado aplicado
 *     (`paymentApplyIdempotencyKey`). Mismo (pago, estado) = no hace nada; un estado nuevo del mismo pago se aplica una vez.
 *  4. Solo un pago `approved` cambia estados. `rejected`, `pending`, `cancelled`, `refunded` y `charged_back` solo se
 *     REGISTRAN (D24): no tocan `Subscription` ni `Tenant.status` (SEC-03).
 *  5. Un aprobado se acepta si el monto es el que se cobra a ese tenant (el precio que fija la API, nunca el cliente; mientras
 *     la marca `providerAmountTarget` este activa, tambien el monto PREVIO de la preaprobacion) y el
 *     tenant no esta `canceled`/`purged` (L11: se reactiva con `recontracted` + onboard, no con un pago): si no, queda
 *     registrado, sin efectos, y se avisa al equipo (alerta de ErrorLog, sin datos personales).
 *  6. El cambio de `Tenant.status` (`payment_registered`) lo aplica `system` (unico rol con ese permiso, D20) en una
 *     transaccion aparte, DESPUES de commitear el pago, solo si el periodo pagado cubre hoy y con el estado leido en esa
 *     misma transaccion. Si el proceso cae entre las dos, un reintento del webhook (o la conciliacion) la completa:
 *     es idempotente y se evalua tambien ante un pago ya aplicado.
 */

export type ApplyOutcome =
  /** Estado nuevo del pago aplicado (aprobado con efectos, o registrado sin cambio de estados). */
  | "applied"
  /** Mismo (pago, estado) ya aplicado: no hizo nada (puede completar un cambio de `Tenant.status` pendiente). */
  | "duplicate"
  /** No se pudo ubicar la suscripcion del pago. Sin cambios. */
  | "unmatched"
  /** Inconsistencia (referencia cruzada, monto, tenant inactivo...): registrado si corresponde, sin efectos y con alerta. */
  | "anomaly";

export type BillingAnomaly =
  | "charge_unknown"
  | "charge_amount_mismatch"
  | "charge_closed"
  | "charge_stale"
  | "reference_mismatch"
  | "subscription_ambiguous"
  | "amount_mismatch"
  | "inactive_tenant"
  | "payment_conflict"
  | "pending_plan_missing"
  | "payment_reversed"
  | "payment_unmatched"
  | "payment_in_mediation";

export interface ApplyResult {
  outcome: ApplyOutcome;
  /** Pago aprobado que cambio el estado de la suscripcion (o ya lo habia cambiado). */
  approved: boolean;
  anomaly?: BillingAnomaly;
  tenantId?: string;
}

/** Texto FIJO de cada alerta (ErrorLog): sin ids de pago, montos ni datos del pagador. */
const ANOMALY_MESSAGES: Readonly<Record<BillingAnomaly, { type: string; message: string }>> = {
  charge_unknown: {
    type: "BillingChargeUnknown",
    message:
      "Un pago aprobado nombra un cobro que no existe: no se aplico nada; revisar en Mercado Pago y devolver si corresponde",
  },
  charge_amount_mismatch: {
    type: "BillingChargeAmountMismatch",
    message:
      "Un pago aprobado de un cobro tiene un monto o una moneda distintos a los del cobro: se registro sin aplicar; revisar y devolver si corresponde",
  },
  charge_closed: {
    type: "BillingChargeClosed",
    message:
      "Un pago aprobado llego a un cobro vencido, cancelado, bonificado o ya pagado: se registro sin aplicar; devolver el pago a mano",
  },
  charge_stale: {
    type: "BillingChargeStale",
    message:
      "Un pago aprobado de un prorrateo ya no se puede aplicar (cambio el plan, el ciclo o la suscripcion): se registro sin aplicar; devolver el pago a mano",
  },
  reference_mismatch: {
    type: "BillingReferenceMismatch",
    message:
      "Un pago de Mercado Pago no coincide con la suscripcion que lo identifica: no se aplico ningun cambio",
  },
  subscription_ambiguous: {
    type: "BillingSubscriptionAmbiguous",
    message:
      "Un id de suscripcion del proveedor identifica a mas de una suscripcion: no se aplico nada",
  },
  amount_mismatch: {
    type: "BillingAmountMismatch",
    message:
      "Un pago aprobado tiene un monto distinto al que se cobra a la inmobiliaria: se registro sin cambiar estados; revisar",
  },
  inactive_tenant: {
    type: "BillingApprovedOnInactiveTenant",
    message:
      "Pago aprobado de una inmobiliaria cancelada o purgada: se registro sin reactivarla (requiere recontratacion); revisar",
  },
  payment_conflict: {
    type: "BillingPaymentConflict",
    message: "Un pago del proveedor ya esta registrado en otra suscripcion: no se aplico nada",
  },
  pending_plan_missing: {
    type: "BillingPendingPlanMissing",
    message: "El plan pendiente de una suscripcion ya no existe: no se aplico el cambio de plan",
  },
  payment_unmatched: {
    type: "BillingPaymentUnmatched",
    message:
      "Un pago aprobado de Mercado Pago no se pudo ubicar en ninguna suscripcion ni cobro (preaprobacion reemplazada o cancelada, cobro en vuelo o referencia ausente): no se aplico nada; revisarlo en Mercado Pago y devolverlo o regularizarlo a mano",
  },
  payment_in_mediation: {
    type: "BillingPaymentInMediation",
    message:
      "Un pago ya aprobado paso a mediacion en Mercado Pago: se conserva como aprobado y no se aplica ningun cambio; seguir la disputa en Mercado Pago",
  },
  payment_reversed: {
    type: "BillingPaymentReversed",
    message:
      "Un pago de Mercado Pago fue reembolsado o contracargado: no se aplico ningun efecto; revisar si el periodo o el cobro ya estaban pagados",
  },
};

/** Texto FIJO de la alerta del monto de la preaprobacion que lleva demasiado tiempo sin sincronizarse (sin ids ni montos). */
const AMOUNT_SYNC_STALE_MESSAGE =
  "El monto de una preaprobacion no se logra actualizar en Mercado Pago hace mas de un dia tras un upgrade: se sigue cobrando el monto anterior; corregirlo a mano";

const isReversal = (payment: ProviderPayment): boolean =>
  payment.status === "refunded" || payment.status === "charged_back";

export interface PaymentsServiceDeps {
  sequelize: Sequelize;
  clock: Clock;
  provider: MercadoPagoClient;
  errorLog?: ErrorRecorder | undefined;
  logger?: RunnerLogger | undefined;
}

interface TenantApplyResult extends ApplyResult {
  coveredThrough: DayKey | null;
  cancelProviderIds: string[];
  /** Preferencia de Checkout Pro del cobro que este pago acaba de cerrar: se vence en Mercado Pago (mejor esfuerzo). */
  closedPreferenceId?: string | null;
}

/**
 * Ultimos caracteres del id de un pago del proveedor: lo justo para que el equipo lo ubique en Mercado Pago sin guardar el id
 * completo en un registro de errores (politica de logs: nunca ids de pago ni datos del pagador).
 */
export function paymentIdSuffix(providerPaymentId: string): string {
  return providerPaymentId.slice(-4);
}

const PROVIDER = "mercadopago" as const;

export function createPaymentsService(deps: PaymentsServiceDeps) {
  const { sequelize, clock, provider, errorLog, logger } = deps;
  const lookup = createSubscriptionLookupRepository(sequelize);
  const chargeLookup = createChargeLookupRepository(sequelize);
  const tenantStatus = createTenantStatusRepository(sequelize);
  const lifecycle = createLifecycleService({ sequelize, clock });

  /** Alerta sin datos personales ni del pago. Se llama SIEMPRE fuera de un contexto de tenant. */
  async function raise(anomaly: BillingAnomaly, tenantId: string | undefined): Promise<void> {
    const entry = ANOMALY_MESSAGES[anomaly];
    logger?.warn({ anomaly }, "billing anomaly");
    await errorLog?.recordError({
      source: "api",
      errorType: entry.type,
      message: entry.message,
      route: "billing:payment-apply",
      ...(tenantId ? { tenantId } : {}),
    });
  }

  async function applyInTenant(input: {
    tenantId: string;
    subscriptionId: string;
    payment: ProviderPayment;
    nextPaymentDay: DayKey | null;
  }): Promise<TenantApplyResult> {
    const { tenantId, subscriptionId, payment, nextPaymentDay } = input;
    const { transaction } = requireContext();
    const none = { approved: false, coveredThrough: null, cancelProviderIds: [] as string[] };

    const tenant = await TenantModel.findOne({
      where: { id: tenantId },
      attributes: ["id", "status", "timezone"],
      transaction,
    });
    const sub = await SubscriptionModel.findOne({
      where: { tenantId, id: subscriptionId },
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!tenant || !sub) return { ...none, outcome: "unmatched" };

    const providerId = payment.providerSubscriptionId;
    const isPending = sub.pendingProviderSubscriptionId === providerId;
    const isCurrent = sub.providerSubscriptionId === providerId;
    if (providerId === null || (!isPending && !isCurrent)) return { ...none, outcome: "unmatched" };

    const pendingPlan =
      isPending && sub.pendingPlanId
        ? await PlanModel.findOne({ where: { id: sub.pendingPlanId }, transaction })
        : null;
    // El monto esperado es el que FIJO el checkout (`pendingPriceSnapshot`) o el vigente de la suscripcion: nunca el
    // `Plan.priceAmount` de hoy (un cambio de lista entre el checkout y el cobro no habilita ni rechaza un pago).
    const pendingMissing = isPending && (!pendingPlan || sub.pendingPriceSnapshot === null);
    const expectedAmount = isPending ? sub.pendingPriceSnapshot : sub.priceSnapshot;
    // Con la marca del monto activa (el PUT a Mercado Pago aun no se aplico) el monto ANTERIOR de la preaprobacion vigente
    // tambien es valido: Mercado Pago lo sigue cobrando. Sin marca, o en un cambio pendiente, no.
    // Vale el monto previo y todo lo que se empujo (incluso un PUT en vuelo cuando otro upgrade cambio el objetivo), hasta
    // `PROVIDER_AMOUNT_PREVIOUS_MAX_DAYS` desde la marca: despues se retiene como `amount_mismatch` y alerta.
    const previousAmounts = isPending
      ? []
      : acceptablePreviousAmounts(sub, clock.now(), PROVIDER_AMOUNT_PREVIOUS_MAX_DAYS);
    const amountMatches =
      payment.amount === expectedAmount || previousAmounts.includes(payment.amount);

    const finalKey = paymentApplyIdempotencyKey(payment.providerPaymentId, payment.status);
    const where = { tenantId, provider: PROVIDER, providerPaymentId: payment.providerPaymentId };
    let row = await PaymentModel.findOne({ where, transaction });

    // Un pago ya aplicado de forma DEFINITIVA (su clave es la final) es un duplicado: se devuelve antes de reevaluar nada.
    // Si no, un cambio de precio o de plan posterior haria que la reentrega de un pago viejo (del plan anterior) pareciera
    // una anomalia de monto. `held` se evalua solo si el pago es nuevo o estaba retenido.
    if (row && row.appliedKey === finalKey) {
      return {
        ...none,
        outcome: "duplicate",
        approved: payment.status === "approved",
        coveredThrough: sub.currentPeriodEnd,
      };
    }
    // Un pago ya APROBADO nunca retrocede a `pending`: en Mercado Pago eso solo pasa al abrirse una mediacion (`in_mediation`).
    // Se conserva aprobado y se avisa al equipo (texto fijo).
    if (row && row.status === "approved" && payment.status === "pending") {
      return {
        ...none,
        outcome: "anomaly",
        anomaly: "payment_in_mediation",
        coveredThrough: sub.currentPeriodEnd,
      };
    }

    // Un aprobado con anomalia se REGISTRA pero queda "retenido": su clave de idempotencia NO es la de `approved`, asi un
    // reintento o la conciliacion lo reevaluan cuando la causa se resuelve (revision manual, recontratacion).
    const held: BillingAnomaly | null =
      payment.status !== "approved"
        ? null
        : pendingMissing
          ? "pending_plan_missing"
          : tenant.status === "canceled" || tenant.status === "purged"
            ? "inactive_tenant"
            : !amountMatches
              ? "amount_mismatch"
              : null;
    const key = held ? `${finalKey}:held` : finalKey;
    let isNewState = false;
    if (row) {
      if (row.appliedKey !== key) {
        row.status = payment.status;
        // El monto y la moneda acompanan al estado: un pago registrado `pending` que despues se aprueba con otro monto no deja
        // la fila vieja (el `charge_guard` compara el monto del pago con el del cobro).
        row.amount = payment.amount;
        row.currency = payment.currency;
        row.appliedKey = key;
        row.paidAt = payment.status === "approved" ? paidAt(payment) : row.paidAt;
        await row.save({ transaction });
        isNewState = true;
      }
    } else {
      // `ignoreDuplicates` = ON CONFLICT DO NOTHING: un conflicto con la fila de OTRO tenant (invisible por RLS) no aborta la
      // transaccion; se detecta porque despues la fila propia no aparece.
      await PaymentModel.bulkCreate(
        [
          {
            tenantId,
            subscriptionId: sub.id,
            provider: PROVIDER,
            providerPaymentId: payment.providerPaymentId,
            status: payment.status,
            amount: payment.amount,
            currency: payment.currency,
            appliedKey: key,
            paidAt: payment.status === "approved" ? paidAt(payment) : null,
            createdAt: new Date(payment.createdAt),
          },
        ],
        { ignoreDuplicates: true, returning: false, transaction },
      );
      row = await PaymentModel.findOne({ where, transaction });
      if (!row) return { ...none, outcome: "anomaly", anomaly: "payment_conflict" };
      isNewState = true;
    }

    const coveredThrough = sub.currentPeriodEnd;
    if (payment.status !== "approved") {
      // Registrado, sin cambio de estados (SEC-03, D24). Un reembolso o contracargo nuevo avisa al equipo (texto fijo).
      return {
        ...none,
        outcome: isNewState ? "applied" : "duplicate",
        coveredThrough,
        ...(isNewState && isReversal(payment) ? { anomaly: "payment_reversed" as const } : {}),
      };
    }
    // Con anomalia: SIEMPRE se informa (tambien al reentregarlo) y nunca cuenta como un pago con efectos.
    if (held) return { ...none, outcome: "anomaly", anomaly: held, coveredThrough };
    if (!isNewState) {
      return { ...none, outcome: "duplicate", approved: true, coveredThrough };
    }
    if (nextPaymentDay === null) {
      // El llamador ya lo exige antes de abrir la transaccion; defensa por si cambia.
      throw new MercadoPagoUnavailableError("sin proximo cobro");
    }

    // Efectos de un pago aprobado: periodo cubierto, suscripcion activa y, si era un alta o un cambio de plan, el plan nuevo
    // con su snapshot regrabado (D24: alta y upgrade rigen al confirmarse el pago; el downgrade, cuando cobra el fin del periodo).
    const cancelProviderIds: string[] = [];
    // D43.4: el ciclo del cambio pendiente (el vigente si el pendiente no lo trae: filas anteriores a D43).
    const cycle: BillingCycle =
      isPending && pendingPlan ? (sub.pendingBillingCycle ?? sub.billingCycle) : sub.billingCycle;
    if (isPending && pendingPlan) {
      const previous = sub.providerSubscriptionId;
      Object.assign(
        sub,
        // El precio y el ciclo que rigen son los que fijo el checkout.
        subscriptionFieldsFor(pendingPlan, {
          billingCycle: cycle,
          amount: sub.pendingPriceSnapshot!,
        }),
      );
      sub.providerSubscriptionId = sub.pendingProviderSubscriptionId;
      sub.pendingPlanId = null;
      sub.pendingProviderSubscriptionId = null;
      sub.pendingPriceSnapshot = null;
      sub.pendingBillingCycle = null;
      // La preaprobacion nueva ya nacio con su monto: no hay nada que sincronizar ni cancelacion que informar.
      clearProviderAmountSync(sub);
      sub.providerCancelledAt = null;
      if (previous && previous !== sub.providerSubscriptionId) cancelProviderIds.push(previous);
    }
    sub.status = "active";
    // El periodo cubierto se acota con la fecha del PROPIO pago: nunca pasa de un ciclo desde el dia en que se pago, aunque
    // el proximo cobro que informa Mercado Pago ya sea posterior (un pago viejo recuperado tarde no cubre el ciclo actual).
    // Tambien nunca pasa del dia anterior al proximo cobro, y nunca retrocede.
    const paidDay = toDayKey(paidAt(payment), tenant.timezone);
    const end = minDay(addDays(nextPaymentDay, -1), cycleEnd(paidDay, BILLING_CYCLE_MONTHS[cycle]));
    sub.currentPeriodEnd =
      sub.currentPeriodEnd !== null && sub.currentPeriodEnd > end ? sub.currentPeriodEnd : end;
    await sub.save({ transaction });
    return {
      outcome: "applied",
      approved: true,
      coveredThrough: sub.currentPeriodEnd,
      cancelProviderIds,
    };
  }

  /**
   * Aplica un pago de un `Charge` (D43.1, D43.6) dentro de la transaccion de SU tenant, con el cobro bloqueado (`FOR UPDATE`).
   * El tenant sale del cobro (lectura puntual de `system`), nunca del pago. Reglas, en orden:
   *  - Solo `approved` cambia estados; el resto solo se registra.
   *  - Un aprobado exige: monto y moneda IGUALES (exacto) a los del cobro; cobro `pending` y no vencido al momento en que se
   *    inicio el pago (un ticket pagado antes del vencimiento y acreditado despues si vale); tenant no cancelado ni purgado; y, en
   *    un prorrateo, que la suscripcion siga siendo la misma (mismo ciclo, plan actual inferior al del cobro). Si algo falla el
   *    pago queda REGISTRADO y retenido (`:held`), sin efectos, y se avisa al equipo (devolucion manual).
   *  - Idempotencia: `Payment` unico por (proveedor, pago) con la clave del ultimo estado aplicado.
   * Orden de locks (igual en el checkout y en `cancelPending`; ver el README): Subscription -> Charge. Un prorrateo se identifica
   * SIN bloquear y, si lo es, la suscripcion se bloquea ANTES que el cobro; asi el webhook no invierte el orden del checkout.
   */
  async function applyChargeInTenant(input: {
    tenantId: string;
    chargeId: string;
    payment: ProviderPayment;
  }): Promise<TenantApplyResult & { amountSync: boolean }> {
    const { tenantId, chargeId, payment } = input;
    const { transaction } = requireContext();
    const none = {
      approved: false,
      coveredThrough: null,
      cancelProviderIds: [] as string[],
      amountSync: false,
    };
    const tenant = await TenantModel.findOne({
      where: { id: tenantId },
      attributes: ["id", "status", "timezone"],
      transaction,
    });
    const peek = await ChargeModel.findOne({
      where: { tenantId, id: chargeId },
      attributes: ["id", "tenantId", "kind"],
      transaction,
    });
    const sub: SubscriptionModel | null =
      peek?.kind === "proration"
        ? await SubscriptionModel.findOne({
            where: { tenantId },
            lock: transaction.LOCK.UPDATE,
            transaction,
          })
        : null;
    // El bloqueo devuelve la version vigente de la fila: lo que otra transaccion cerro mientras esperaba ya se ve.
    const charge = await ChargeModel.findOne({
      where: { tenantId, id: chargeId },
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!tenant || !charge) return { ...none, outcome: "unmatched" };

    const finalKey = paymentApplyIdempotencyKey(payment.providerPaymentId, payment.status);
    const where = { tenantId, provider: PROVIDER, providerPaymentId: payment.providerPaymentId };
    let row = await PaymentModel.findOne({ where, transaction });
    // Un pago de OTRO cobro o de una suscripcion con el mismo id del proveedor: conflicto, sin efectos.
    if (row && row.chargeId !== charge.id) {
      return { ...none, outcome: "anomaly", anomaly: "payment_conflict" };
    }
    if (row && row.appliedKey === finalKey) {
      return { ...none, outcome: "duplicate", approved: payment.status === "approved" };
    }
    // Un pago ya APROBADO nunca retrocede a `pending` (mediacion): se conserva y se avisa (texto fijo).
    if (row && row.status === "approved" && payment.status === "pending") {
      return { ...none, outcome: "anomaly", anomaly: "payment_in_mediation" };
    }
    // Este mismo pago ya cerro el cobro (su fila quedo con otra clave, p. ej. por una mediacion anterior a esta regla): no es
    // un segundo pago sobre un cobro cerrado, asi que `charge_closed` no se reevalua contra el.
    if (
      row !== null &&
      payment.status === "approved" &&
      charge.status === "paid" &&
      charge.paidAt !== null &&
      charge.paidAt.getTime() === paidAt(payment).getTime()
    ) {
      row.appliedKey = finalKey;
      row.status = "approved";
      await row.save({ transaction });
      return { ...none, outcome: "duplicate", approved: true };
    }

    let held: BillingAnomaly | null = null;
    // Ventana del vencimiento: el pago se INICIO antes de vencer el link (un ticket offline puede acreditarse despues).
    const startedInTime =
      charge.expiresAt !== null &&
      new Date(payment.createdAt).getTime() <= charge.expiresAt.getTime();
    if (payment.status === "approved") {
      if (payment.amount !== charge.amount || payment.currency !== charge.currency) {
        held = "charge_amount_mismatch";
      } else if (charge.status !== "pending" || !startedInTime) {
        held = "charge_closed";
      } else if (tenant.status === "canceled" || tenant.status === "purged") {
        held = "inactive_tenant";
      } else if (
        charge.kind === "setup" &&
        (await ChargeModel.findOne({
          where: { tenantId, kind: "setup", status: ["paid", "waived"] },
          attributes: ["id", "tenantId"],
          transaction,
        }))
      ) {
        // La configuracion ya se cerro por otro cobro (pagado o bonificado): este pago no se aplica (devolucion manual).
        held = "charge_closed";
      } else if (charge.kind === "proration") {
        const current = sub
          ? await PlanModel.findOne({ where: { id: sub.planId }, transaction })
          : null;
        const target = await PlanModel.findOne({ where: { id: charge.planId }, transaction });
        if (
          !sub ||
          sub.providerSubscriptionId === null ||
          sub.billingCycle !== charge.billingCycle ||
          charge.targetAmount === null ||
          !current ||
          !target ||
          comparePlans(target.slug, current.slug) <= 0 ||
          // El periodo ya avanzo desde que se creo el cobro (se renovo con el link abierto): la diferencia se calculo para el
          // periodo viejo y no puede aplicarse al nuevo.
          (charge.referencePeriodEnd !== null &&
            sub.currentPeriodEnd !== null &&
            sub.currentPeriodEnd > charge.referencePeriodEnd)
        ) {
          held = "charge_stale";
        }
      }
    }
    const key = held ? `${finalKey}:held` : finalKey;
    let isNewState = false;
    if (row) {
      if (row.appliedKey !== key) {
        row.status = payment.status;
        row.amount = payment.amount;
        row.currency = payment.currency;
        row.appliedKey = key;
        row.paidAt = payment.status === "approved" ? paidAt(payment) : row.paidAt;
        await row.save({ transaction });
        isNewState = true;
      }
    } else {
      await PaymentModel.bulkCreate(
        [
          {
            tenantId,
            subscriptionId: null,
            chargeId: charge.id,
            provider: PROVIDER,
            providerPaymentId: payment.providerPaymentId,
            status: payment.status,
            amount: payment.amount,
            currency: payment.currency,
            appliedKey: key,
            paidAt: payment.status === "approved" ? paidAt(payment) : null,
            createdAt: new Date(payment.createdAt),
          },
        ],
        { ignoreDuplicates: true, returning: false, transaction },
      );
      row = await PaymentModel.findOne({ where, transaction });
      if (!row) return { ...none, outcome: "anomaly", anomaly: "payment_conflict" };
      isNewState = true;
    }

    if (payment.status !== "approved") {
      return {
        ...none,
        outcome: isNewState ? "applied" : "duplicate",
        ...(isNewState && isReversal(payment) ? { anomaly: "payment_reversed" as const } : {}),
      };
    }
    if (held) return { ...none, outcome: "anomaly", anomaly: held };
    if (!isNewState) return { ...none, outcome: "duplicate", approved: true };

    // Efectos de un pago aprobado y valido: el cobro pasa a `paid`; un prorrateo cambia el plan en el acto.
    charge.status = "paid";
    charge.paidAt = paidAt(payment);
    await charge.save({ transaction });
    let amountSync = false;
    if (charge.kind === "proration" && sub && charge.targetAmount !== null) {
      const target = await PlanModel.findOne({ where: { id: charge.planId }, transaction });
      if (!target) return { ...none, outcome: "anomaly", anomaly: "charge_stale" };
      // Mismo ciclo, plan nuevo: el precio que rige es el que fijo el link (`targetAmount`), no el de la lista de hoy.
      const previousPrice = sub.priceSnapshot;
      Object.assign(
        sub,
        subscriptionFieldsFor(target, {
          billingCycle: charge.billingCycle,
          amount: charge.targetAmount,
        }),
      );
      markProviderAmountSync(sub, {
        previousPrice,
        target: charge.targetAmount,
        now: clock.now(),
      });
      await sub.save({ transaction });
      amountSync = true;
    }
    return {
      ...none,
      outcome: "applied",
      approved: true,
      amountSync,
      closedPreferenceId: charge.providerPreferenceId,
    };
  }

  /** Pago de un `Charge` (`external_reference` `chg:<id>`): ubica el tenant por el cobro, no por el pago. */
  async function applyChargePayment(
    payment: ProviderPayment,
    chargeId: string,
  ): Promise<ApplyResult> {
    // Un pago de un cobro unico no pertenece a ninguna preaprobacion: si trae una, la referencia y el pago se contradicen.
    if (payment.providerSubscriptionId !== null) {
      await raise("reference_mismatch", undefined);
      return { outcome: "anomaly", approved: false, anomaly: "reference_mismatch" };
    }
    const ref = await chargeLookup.findById(chargeId);
    if (ref === null) {
      // Plata aprobada sin cobro conocido (p. ej. fallo el commit tras crear la preferencia): se avisa al equipo.
      if (payment.status === "approved") {
        await raise("charge_unknown", undefined);
        return { outcome: "anomaly", approved: false, anomaly: "charge_unknown" };
      }
      return { outcome: "unmatched", approved: false };
    }
    const result = await withPaymentWriterContext(sequelize, ref.tenantId, () =>
      applyChargeInTenant({ tenantId: ref.tenantId, chargeId: ref.chargeId, payment }),
    );
    if (result.anomaly) await raise(result.anomaly, ref.tenantId);
    // El cobro quedo pagado: el link ya no debe poder pagarse otra vez (mejor esfuerzo; un segundo pago igual quedaria retenido).
    if (result.outcome === "applied" && result.approved && result.closedPreferenceId) {
      await expireChargePreference({ provider, clock, logger }, result.closedPreferenceId);
    }
    // El monto de la preaprobacion se actualiza FUERA de la transaccion (llamada externa); si falla, el cron lo reintenta
    // (`Subscription.providerAmountTarget` sigue puesto) y es idempotente.
    if (result.amountSync) {
      await syncProviderAmount(ref.tenantId).catch(() => {
        logger?.warn({}, "billing: no se pudo actualizar el monto en el proveedor (se reintenta)");
      });
    }
    return {
      outcome: result.outcome,
      approved: result.approved,
      tenantId: ref.tenantId,
      ...(result.anomaly ? { anomaly: result.anomaly } : {}),
    };
  }

  /**
   * Un pago que no se ubico. Si esta APROBADO se avisa al equipo (`BillingPaymentUnmatched`, texto fijo, con solo el sufijo del id
   * del pago para ubicarlo en Mercado Pago) y el resultado lleva la alerta; los demas estados no cambian nada y no alertan.
   * No se guarda en ninguna tabla: una tabla global de pagos huerfanos escrita por `system` ampliaria D20 y necesita una decision.
   */
  async function unmatchedResult(
    payment: ProviderPayment,
    tenantId: string | undefined,
  ): Promise<ApplyResult> {
    if (payment.status !== "approved") {
      return { outcome: "unmatched", approved: false, ...(tenantId ? { tenantId } : {}) };
    }
    const entry = ANOMALY_MESSAGES.payment_unmatched;
    logger?.warn({ anomaly: "payment_unmatched" }, "billing anomaly");
    await errorLog?.recordError({
      source: "api",
      errorType: entry.type,
      message: `${entry.message} (pago terminado en ${paymentIdSuffix(payment.providerPaymentId)})`,
      route: "billing:payment-unmatched",
      ...(tenantId ? { tenantId } : {}),
    });
    return {
      outcome: "unmatched",
      approved: false,
      anomaly: "payment_unmatched",
      ...(tenantId ? { tenantId } : {}),
    };
  }

  /**
   * D43.5: empuja a Mercado Pago el monto nuevo de la preaprobacion tras un upgrade. `Subscription.providerAmountTarget` no nulo
   * = pendiente. Idempotente (el mismo monto se puede mandar N veces) y reintentable: el cron `billing-pending-poll` lo repite.
   * Devuelve `true` si quedo sincronizado (o no habia nada). Reglas:
   *  - No se intenta el PUT si la preaprobacion vigente esta marcada cancelada (`providerCancelledAt`) o si Mercado Pago no la
   *    informa `authorized` (se consulta su estado): un PUT sobre una preaprobacion que no cobra solo falla.
   *  - Un rechazo definitivo del PUT se avisa al equipo (texto fijo) en cada intento.
   *  - Mientras la marca siga puesta, un cobro al monto anterior se acepta (ver `applyInTenant`). Si la marca lleva mas de
   *    `AMOUNT_SYNC_STALE_HOURS` se avisa al equipo (`BillingProviderAmountSyncStale`, texto fijo) en cada pasada del cron; el
   *    registro de errores agrupa por huella, asi no se multiplica.
   */
  async function syncProviderAmount(tenantId: string): Promise<boolean> {
    const pending = await withTenantContext(sequelize, tenantId, async () => {
      const sub = await SubscriptionModel.findOne({
        where: { tenantId },
        attributes: [
          "id",
          "tenantId",
          "providerSubscriptionId",
          "providerAmountTarget",
          "providerAmountTargetSince",
          "providerCancelledAt",
          "currency",
        ],
        transaction: requireContext().transaction,
      });
      if (!sub || sub.providerAmountTarget === null || sub.providerSubscriptionId === null) {
        return null;
      }
      return {
        id: sub.id,
        providerId: sub.providerSubscriptionId,
        amount: sub.providerAmountTarget,
        since: sub.providerAmountTargetSince,
        cancelled: sub.providerCancelledAt !== null,
      };
    });
    if (pending === null) return true;
    if (
      pending.since !== null &&
      clock.now().getTime() - pending.since.getTime() >= AMOUNT_SYNC_STALE_HOURS * 3_600_000
    ) {
      await errorLog?.recordError({
        source: "api",
        errorType: "BillingProviderAmountSyncStale",
        message: AMOUNT_SYNC_STALE_MESSAGE,
        route: "billing:provider-amount-sync",
        tenantId,
      });
    }
    if (pending.cancelled) return false;
    try {
      const remote = await provider.getSubscription(pending.providerId);
      if (remote === null || remote.status !== "authorized") return false;
    } catch (error) {
      if (
        error instanceof MercadoPagoUnavailableError ||
        error instanceof MercadoPagoRejectedError
      ) {
        return false;
      }
      throw error;
    }
    // Antes del PUT se deja constancia (durable) del monto que se empuja: si otro upgrade cambia el objetivo mientras el PUT esta
    // en vuelo, Mercado Pago puede cobrar este monto y el pago se acepta (`acceptablePreviousAmounts`). Si la marca ya cambio, no
    // se empuja un monto desactualizado: lo reintenta el cron con el objetivo vigente.
    const recorded = await withTenantContext(sequelize, tenantId, async () => {
      const { transaction } = requireContext();
      const sub = await SubscriptionModel.findOne({
        where: { tenantId, id: pending.id },
        lock: transaction.LOCK.UPDATE,
        transaction,
      });
      if (
        !sub ||
        sub.providerSubscriptionId !== pending.providerId ||
        sub.providerAmountTarget !== pending.amount
      ) {
        return false;
      }
      const pushed = sub.providerAmountPushed ?? [];
      if (!pushed.includes(pending.amount)) {
        sub.providerAmountPushed = [...pushed, pending.amount];
        await sub.save({ transaction });
      }
      return true;
    });
    if (!recorded) return false;
    try {
      await provider.updateSubscriptionAmount(pending.providerId, pending.amount, "ARS");
    } catch (error) {
      if (error instanceof MercadoPagoUnavailableError) return false;
      await errorLog?.recordError({
        source: "api",
        errorType: "BillingProviderAmountSyncRejected",
        message:
          "Mercado Pago rechazo actualizar el monto de una preaprobacion tras un upgrade: corregirlo a mano para no cobrar el monto viejo",
        route: "billing:provider-amount-sync",
        tenantId,
      });
      return false;
    }
    // Solo se limpia si nadie lo cambio mientras tanto (otro upgrade, otra preaprobacion).
    await withTenantContext(sequelize, tenantId, async () => {
      await SubscriptionModel.update(
        {
          providerAmountTarget: null,
          providerAmountPrevious: null,
          providerAmountTargetSince: null,
          providerAmountPushed: null,
        },
        {
          where: {
            tenantId,
            id: pending.id,
            providerSubscriptionId: pending.providerId,
            providerAmountTarget: pending.amount,
          },
          transaction: requireContext().transaction,
        },
      );
    });
    return true;
  }

  return {
    syncProviderAmount,
    /**
     * Aplica un pago consultado a la API de Mercado Pago. Lanza `MercadoPagoUnavailableError` si Mercado Pago no
     * responde (el webhook devuelve 503 y se reintenta). Nunca lanza por un dato raro del pago: lo reporta como
     * `unmatched` o `anomaly` sin cambiar estados.
     */
    async applyProviderPayment(payment: ProviderPayment): Promise<ApplyResult> {
      // D43: un pago de un cobro unico (`chg:`) sigue su propio camino; el resto, el de la suscripcion (`sub:`).
      const reference = parseMercadoPagoAnyReference(payment.externalReference);
      if (reference?.kind === "charge") return applyChargePayment(payment, reference.id);
      const providerSubscriptionId = payment.providerSubscriptionId;
      // Un pago APROBADO que no se ubica es plata cobrada sin rastro: se avisa siempre (texto fijo, sin tenant).
      if (providerSubscriptionId === null) return unmatchedResult(payment, undefined);
      const ref = await lookup.findByProviderSubscriptionId(providerSubscriptionId);
      if (ref === null) return unmatchedResult(payment, undefined);
      if (ref === "ambiguous") {
        await raise("subscription_ambiguous", undefined);
        return { outcome: "anomaly", approved: false, anomaly: "subscription_ambiguous" };
      }
      // El pago debe nombrar a ESTA suscripcion: un id del proveedor de un tenant con la referencia de otro no se aplica.
      if (parseMercadoPagoExternalReference(payment.externalReference) !== ref.subscriptionId) {
        await raise("reference_mismatch", ref.tenantId);
        return {
          outcome: "anomaly",
          approved: false,
          anomaly: "reference_mismatch",
          tenantId: ref.tenantId,
        };
      }

      // Lo que se necesita de Mercado Pago, ANTES de abrir la transaccion (ninguna llamada externa con la base abierta):
      // el dia del proximo cobro define hasta cuando cubre un pago aprobado.
      let nextPaymentDay: DayKey | null = null;
      if (payment.status === "approved") {
        const remote = await provider.getSubscription(providerSubscriptionId);
        nextPaymentDay = remote?.nextPaymentDay ?? null;
        // Sin proximo cobro no se puede fijar el periodo: se reintenta (503) en vez de aprobar a ciegas.
        if (nextPaymentDay === null) throw new MercadoPagoUnavailableError("sin proximo cobro");
      }

      const result = await withPaymentWriterContext(sequelize, ref.tenantId, () =>
        applyInTenant({
          tenantId: ref.tenantId,
          subscriptionId: ref.subscriptionId,
          payment,
          nextPaymentDay,
        }),
      );

      if (result.outcome === "unmatched") return unmatchedResult(payment, ref.tenantId);
      if (result.anomaly) await raise(result.anomaly, ref.tenantId);

      // `payment_registered`: solo con un pago aprobado aplicado (o ya aplicado) y el periodo cubriendo hoy.
      if (result.approved && result.coveredThrough) {
        const covered = result.coveredThrough;
        const now = clock.now();
        const changed = await tenantStatus.transition(ref.tenantId, (tenant) => {
          if (lifecycleEventForPayment("approved", tenant.status) === null) return null;
          if (daysSinceOverdue(covered, now, tenant.timezone) >= 0) return null;
          // L11: un tenant en mora (past_due, blocked, site_suspended) vuelve a `active` por un pago registrado.
          const check = checkReactivation({
            status: tenant.status,
            currentPeriodEnd: covered,
            now,
            timezone: tenant.timezone,
          });
          return check.ok && check.event === "payment_registered" ? check.next : null;
        });
        // Aviso de reactivacion por outbox (uno por dia); un fallo del aviso no revierte la reactivacion.
        if (changed === "active") {
          await lifecycle.noticeReactivated(ref.tenantId).catch(() => {
            logger?.warn({}, "billing: no se pudo encolar el aviso de reactivacion");
          });
        }
      }
      // Cobro rechazado con la suscripcion ya vencida: aviso de cobro fallido (una vez por ciclo de impago, D24).
      if (payment.status === "rejected" && result.outcome === "applied") {
        await lifecycle.noticePastDueIfOverdue(ref.tenantId).catch(() => {
          logger?.warn({}, "billing: no se pudo encolar el aviso de cobro rechazado");
        });
      }

      // Mejor esfuerzo: la suscripcion vieja del proveedor ya no se cobra. Un fallo no revierte el cambio de plan.
      for (const id of result.cancelProviderIds) {
        try {
          await provider.cancelSubscription(id);
        } catch {
          logger?.warn({}, "billing: no se pudo cancelar la suscripcion anterior en el proveedor");
          await errorLog?.recordError({
            source: "api",
            errorType: "BillingProviderCancelFailed",
            message:
              "No se pudo cancelar en Mercado Pago la suscripcion anterior tras un cambio de plan: cancelarla a mano para no cobrar doble",
            route: "billing:payment-apply",
            tenantId: ref.tenantId,
          });
        }
      }

      return {
        outcome: result.outcome,
        approved: result.approved,
        tenantId: ref.tenantId,
        ...(result.anomaly ? { anomaly: result.anomaly } : {}),
      };
    },
  };
}

const minDay = (a: DayKey, b: DayKey): DayKey => (a < b ? a : b);

/**
 * Ultimo dia de un ciclo MENSUAL que arranca en `day`: el mismo dia del mes siguiente menos uno (el dia 31 se ajusta al
 * ultimo del mes siguiente). `2026-11-11` -> `2026-12-10`.
 */
export function monthlyCycleEnd(day: DayKey): DayKey {
  return cycleEnd(day, 1);
}

/**
 * Ultimo dia de un ciclo de `months` meses que arranca en `day` (D43.4): el mismo dia `months` meses despues menos uno (el
 * dia 31 se ajusta al ultimo del mes). `cycleEnd("2026-11-11", 3)` -> `2027-02-10`.
 */
export function cycleEnd(day: DayKey, months: number): DayKey {
  return addDays(addMonthsToDay(day, months), -1);
}

function paidAt(payment: ProviderPayment): Date {
  return new Date(payment.approvedAt ?? payment.createdAt);
}

export type PaymentsService = ReturnType<typeof createPaymentsService>;
