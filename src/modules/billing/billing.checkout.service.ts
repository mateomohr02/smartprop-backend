import { randomUUID } from "node:crypto";
import {
  addDays,
  BILLING_CYCLE_MONTHS,
  billingPeriodStart,
  buildFeaturesSnapshot,
  buildMercadoPagoExternalReference,
  CheckoutResultDtoSchema,
  checkoutBillingCycle,
  classifyPlanChange,
  computeProration,
  isChargeableAmount,
  PRORATION_LINK_TTL_HOURS,
  toDayKey,
  type BillingCycle,
  type CheckoutRequest,
  type CheckoutResultDto,
} from "@smartprop/shared";
import { UniqueConstraintError } from "sequelize";
import { ChargeModel } from "../../db/models/charge.model.js";
import { SubscriptionModel } from "../../db/models/subscription.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { UserModel } from "../../db/models/user.model.js";
import { createPlanPriceRepository } from "../../db/repositories/plan-price.repository.js";
import { createPlanRepository } from "../../db/repositories/plan.repository.js";
import {
  MercadoPagoRejectedError,
  MercadoPagoUnavailableError,
  type MercadoPagoClient,
} from "../../integrations/mercadopago/index.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, notFound, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { zonedDayStart } from "../metrics/metrics.time.js";
import {
  createChargePreference,
  expireChargePreference,
  providerUnavailable,
} from "./billing.charges.js";
import type { BillingConfig } from "./billing.config.js";
import {
  isUnpaidAltaSnapshot,
  markProviderAmountSync,
  subscriptionFieldsFor,
} from "./billing.plans.js";

export interface CheckoutServiceDeps {
  provider: MercadoPagoClient;
  clock: Clock;
  config: Pick<BillingConfig, "backUrl" | "notificationUrl">;
  logger?: RunnerLogger | undefined;
}

const HOUR_MS = 3_600_000;

const conflict = (message: string): CodedError => new CodedError(message, 409, "CONFLICT");

/** Un cambio por vez (D43.5): ya hay un prorrateo o un cambio programado pendiente; el panel pide cancelarlo antes. */
const pendingChangeExists = (): CodedError =>
  new CodedError(
    "Ya hay un cambio de plan pendiente: cancelelo antes de pedir otro",
    409,
    "PENDING_CHANGE_EXISTS",
  );

/**
 * Alta de la suscripcion o cambio de plan y de periodo (`POST /billing/checkout`, P8, UC-12; D24 y D43). Solo ARS, solo planes
 * vendibles, solo precios que existen en `PlanPrice`.
 *  - El `tenantId` sale SOLO de la sesion; el monto sale de `PlanPrice` en la base, nunca del cliente: el cuerpo trae
 *    `planSlug` y, opcional, `billingCycle` (esquema estricto: un `tenantId` o un precio se rechazan).
 *  - ALTA (sin suscripcion confirmada): exige la configuracion `paid` o `waived` (409 `SETUP_REQUIRED`, D43.3). Crea la
 *    preaprobacion con la frecuencia del ciclo; plan, ciclo y features rigen cuando se CONFIRMA el primer pago (D24).
 *  - REGULARIZAR (`past_due`/`blocked`, o el periodo ya vencio): cualquier plan y ciclo vendible (D24.6), sin exigir la
 *    configuracion; una preaprobacion nueva que cobra ya.
 *  - AL DIA (`classifyPlanChange`): mismo plan y ciclo = 409; UPGRADE (mismo ciclo) = prorrateo con un pago unico (Checkout Pro,
 *    48 h) o, si queda bajo `MIN_CHARGE_AMOUNT`, rige ya sin cobro; DOWNGRADE y CAMBIO DE CICLO = preaprobacion nueva que arranca
 *    el dia siguiente al fin del periodo pagado; UPGRADE + CAMBIO DE CICLO = 422 (un cambio por vez). Con un prorrateo o un
 *    cambio programado pendiente no se acepta otro (409): se cancela con `cancelPending`.
 *  - Orden de locks (el mismo que usa el webhook y `cancelPending`; ver el README): Subscription -> Charge (prorrateo pendiente).
 *    Ambos se bloquean ANTES de llamar a Mercado Pago: dos checkouts del mismo tenant se serializan y el segundo ve lo que dejo
 *    el primero.
 *  - Mercado Pago se llama dentro de la transaccion del request (con tope de tiempo) y ANTES de guardar: si falla, nada se
 *    persiste; si falla el guardado, el link o la preaprobacion recien creados se vencen o cancelan (mejor esfuerzo; un pago a un
 *    cobro desconocido genera una alerta, ver `charge_unknown`).
 */
export function createCheckoutService(deps: CheckoutServiceDeps) {
  const { provider, clock, config, logger } = deps;
  const plans = createPlanRepository();
  const prices = createPlanPriceRepository();

  /** Precio vigente de un plan en un ciclo; 422 si no esta cargado o no es cobrable. */
  async function priceOrThrow(planId: string, cycle: BillingCycle, field: string): Promise<number> {
    const price = await prices.find(planId, cycle);
    if (!price || price.amount <= 0) {
      throw new CodedError("El plan no esta disponible para contratar", 422, "PLAN_NOT_SELLABLE", [
        { field, message: "El plan no tiene precio para ese periodo de contratacion" },
      ]);
    }
    return price.amount;
  }

  /** Cancela en Mercado Pago una preaprobacion recien creada cuyo guardado fallo (mejor esfuerzo: nadie la autorizo aun). */
  async function cancelOrphanSubscription(providerSubscriptionId: string): Promise<void> {
    try {
      await provider.cancelSubscription(providerSubscriptionId);
    } catch {
      logger?.warn({}, "billing checkout: no se pudo cancelar la preaprobacion huerfana");
    }
  }

  return {
    async checkout(session: SessionLocals, body: CheckoutRequest): Promise<CheckoutResultDto> {
      const tenantId = requireTenantId();
      const { transaction } = requireContext();
      const now = clock.now();
      const cycle = checkoutBillingCycle(body);

      const plan = await plans.findBySlug(body.planSlug);
      if (!plan) {
        throw new CodedError("El plan no existe", 422, "PLAN_NOT_FOUND", [
          { field: "planSlug", message: "El plan no existe" },
        ]);
      }
      if (!plan.isSellable) {
        throw new CodedError(
          "El plan no esta disponible para contratar",
          422,
          "PLAN_NOT_SELLABLE",
          [{ field: "planSlug", message: "El plan no esta disponible para contratar" }],
        );
      }
      const amount = await priceOrThrow(plan.id, cycle, "billingCycle");

      const tenant = await TenantModel.findOne({
        where: { id: tenantId },
        attributes: ["id", "status", "timezone"],
        transaction,
      });
      if (!tenant) throw notFound();
      if (tenant.status === "canceled" || tenant.status === "purged") {
        // L11: desde `canceled` se vuelve por recontratacion (onboard), no por un checkout.
        throw new CodedError(
          "La inmobiliaria esta dada de baja: para reactivarla contacte a SmartProp",
          409,
          "INVALID_TRANSITION",
          undefined,
        );
      }

      const sub = await SubscriptionModel.findOne({
        where: { tenantId },
        lock: transaction.LOCK.UPDATE,
        transaction,
      });
      // Orden de locks: Subscription -> Charge (prorrateo pendiente). Bloqueado ANTES de hablar con Mercado Pago.
      const pendingCharge = sub
        ? await ChargeModel.findOne({
            where: { tenantId, kind: "proration", status: "pending" },
            attributes: ["id", "tenantId", "expiresAt"],
            lock: transaction.LOCK.UPDATE,
            transaction,
          })
        : null;
      const liveProration =
        pendingCharge !== null && !(pendingCharge.expiresAt && pendingCharge.expiresAt <= now);
      const activated = sub !== null && sub.providerSubscriptionId !== null;
      const today = toDayKey(now, tenant.timezone);

      let startsAt: Date | null = null;
      if (sub && activated) {
        const current = await plans.findById(sub.planId);
        if (!current) throw notFound();
        const periodEnd = sub.currentPeriodEnd;
        // Regularizar un pago vencido (P8, D24.6): con la suscripcion en mora o bloqueada, o con el periodo ya vencido aunque
        // el ciclo todavia no la marco, se admite CUALQUIER plan y ciclo vendible: una preaprobacion nueva que cobra ya.
        const regularizing =
          tenant.status === "past_due" ||
          tenant.status === "blocked" ||
          (periodEnd !== null && today > periodEnd);

        if (regularizing) {
          // Un cambio por vez tambien al regularizar (D43.5): un prorrateo vivo se cancela con `DELETE /billing/pending-change`
          // antes de contratar una preaprobacion nueva (que puede cambiar de plan y dejaria el prorrateo desactualizado).
          if (liveProration) {
            throw pendingChangeExists();
          }
        } else {
          // Un cambio por vez (D43.5): con un prorrateo o un cambio programado en curso no se acepta otro.
          if (sub.pendingPlanId !== null || liveProration) {
            throw pendingChangeExists();
          }
          const kind = classifyPlanChange(
            { planSlug: current.slug, billingCycle: sub.billingCycle },
            { planSlug: plan.slug, billingCycle: cycle },
          );
          if (kind === "same") throw conflict("Ya tiene contratado ese plan");
          if (kind === "upgrade_and_cycle_change") {
            // Un cambio por vez: primero el upgrade (se cobra la diferencia) y despues el cambio de periodo (programado).
            throw validationError([
              {
                field: "billingCycle",
                message:
                  "Para subir de plan y cambiar el periodo hagalo en dos pasos: primero suba de plan y despues cambie el periodo",
              },
            ]);
          }
          if (kind === "upgrade") {
            if (periodEnd === null) throw conflict("La suscripcion no tiene un periodo vigente");
            // Precio del plan NUEVO en el ciclo ACTUAL (que es el pedido: es un upgrade del mismo ciclo).
            const newCycleAmount = await priceOrThrow(plan.id, sub.billingCycle, "planSlug");
            const prorated = computeProration({
              currentCycleAmount: sub.priceSnapshot,
              newCycleAmount,
              periodStart: billingPeriodStart(periodEnd, sub.billingCycle),
              periodEnd,
              today,
            });
            // Una cuenta que no da un entero finito >= 0 es un error del servidor, NUNCA un upgrade gratis.
            if (!Number.isSafeInteger(prorated) || prorated < 0) {
              logger?.error({}, "billing: el prorrateo dio un monto invalido");
              throw new Error("Prorrateo invalido");
            }
            if (!isChargeableAmount(prorated)) {
              // Bajo el minimo cobrable: rige ya, sin cobro (D43.5). El monto de la preaprobacion se empuja a Mercado Pago
              // (`providerAmountTarget`, reintentable por el cron).
              const previousPrice = sub.priceSnapshot;
              Object.assign(
                sub,
                subscriptionFieldsFor(plan, {
                  billingCycle: sub.billingCycle,
                  amount: newCycleAmount,
                }),
              );
              markProviderAmountSync(sub, { previousPrice, target: newCycleAmount, now });
              await sub.save({ transaction });
              return CheckoutResultDtoSchema.parse({ kind: "applied" });
            }
            const chargeId = randomUUID();
            // El link no vive mas que el periodo cuya diferencia se cobra: vence a las 48 h o al terminar el periodo vigente (fin
            // del dia `currentPeriodEnd` del tenant), lo que ocurra primero.
            const periodEndsAt = zonedDayStart(addDays(periodEnd, 1), tenant.timezone);
            const expiresAt = new Date(
              Math.min(now.getTime() + PRORATION_LINK_TTL_HOURS * HOUR_MS, periodEndsAt.getTime()),
            );
            const preference = await createChargePreference(
              { provider, clock, config, logger },
              {
                chargeId,
                title: `SmartProp - Cambio al plan ${plan.name}`,
                amount: prorated,
                expiresAt,
              },
            );
            try {
              // Un prorrateo pendiente ya vencido que el cron aun no cerro se reemplaza (el indice unico admite uno solo).
              if (pendingCharge) {
                pendingCharge.status = "canceled";
                pendingCharge.canceledAt = now;
                await pendingCharge.save({ transaction });
              }
              await ChargeModel.create(
                {
                  id: chargeId,
                  tenantId,
                  kind: "proration",
                  status: "pending",
                  planId: plan.id,
                  billingCycle: sub.billingCycle,
                  amount: prorated,
                  currency: "ARS",
                  targetAmount: newCycleAmount,
                  // El periodo en que se calculo la diferencia: si avanza antes de acreditarse, el pago queda retenido.
                  referencePeriodEnd: periodEnd,
                  priceVariant: null,
                  providerPreferenceId: preference.providerPreferenceId,
                  checkoutUrl: preference.checkoutUrl,
                  expiresAt,
                  createdByUserId: session.userId,
                  createdAt: now,
                },
                { transaction },
              );
            } catch (error) {
              // El guardado fallo (la transaccion hace rollback): el link ya creado en Mercado Pago no debe poder pagarse.
              await expireChargePreference(
                { provider, clock, logger },
                preference.providerPreferenceId,
              );
              throw error;
            }
            return CheckoutResultDtoSchema.parse({
              kind: "proration",
              provider: "mercadopago",
              checkoutUrl: preference.checkoutUrl,
              amount: prorated,
              currency: "ARS",
              chargeId,
            });
          }
          // Downgrade o cambio de periodo: la nueva suscripcion cobra recien al terminar el periodo pagado (D24, D43.5).
          if (periodEnd === null) throw conflict("La suscripcion no tiene un periodo vigente");
          startsAt = zonedDayStart(addDays(periodEnd, 1), tenant.timezone);
        }
      } else {
        // ALTA: exige la configuracion pagada o bonificada (D43.3).
        const closed = await ChargeModel.findOne({
          where: { tenantId, kind: "setup", status: ["paid", "waived"] },
          attributes: ["id", "tenantId"],
          transaction,
        });
        if (!closed) {
          throw new CodedError(
            "Primero debe abonarse la configuracion del sitio",
            409,
            "SETUP_REQUIRED",
          );
        }
      }

      const user = await UserModel.findOne({
        where: { tenantId, id: session.userId },
        attributes: ["id", "tenantId", "email"],
        transaction,
      });
      if (!user) throw notFound();

      const subscriptionId = sub?.id ?? randomUUID();
      const rowNonce = `${String(sub?.updatedAt.getTime() ?? 0)}-${sub?.pendingProviderSubscriptionId ?? "-"}`;
      const externalReference = buildMercadoPagoExternalReference(subscriptionId);
      let created;
      try {
        created = await provider.createSubscription({
          externalReference,
          reason: `SmartProp ${plan.name}`,
          amount,
          currency: "ARS",
          payerEmail: user.email,
          backUrl: config.backUrl,
          startsAt,
          frequencyMonths: BILLING_CYCLE_MONTHS[cycle],
          notificationUrl: config.notificationUrl,
          // El balde horario evita duplicar un pedido repetido; el nonce de la fila (su ultima modificacion y la preaprobacion
          // pendiente que habia) hace que, tras cancelar el cambio pendiente, pedir lo mismo en la misma hora cree una
          // preaprobacion NUEVA y no devuelva la cancelada.
          idempotencyKey: `${externalReference}:${plan.slug}:${cycle}:${startsAt ? startsAt.toISOString().slice(0, 10) : "now"}:${String(Math.floor(now.getTime() / HOUR_MS))}:${rowNonce}`,
        });
      } catch (error) {
        if (
          error instanceof MercadoPagoUnavailableError ||
          error instanceof MercadoPagoRejectedError
        ) {
          logger?.warn({}, "billing checkout: el proveedor no creo la suscripcion");
          throw providerUnavailable();
        }
        throw error;
      }
      const result = CheckoutResultDtoSchema.safeParse(
        startsAt
          ? {
              kind: "scheduled",
              provider: "mercadopago",
              checkoutUrl: created.checkoutUrl,
              effectiveAt: startsAt.toISOString(),
            }
          : { kind: "subscription", provider: "mercadopago", checkoutUrl: created.checkoutUrl },
      );
      if (!result.success) {
        logger?.warn({}, "billing checkout: el proveedor devolvio una direccion de pago invalida");
        throw providerUnavailable();
      }

      let replacedPending: string | null = null;
      if (!sub) {
        // Alta: sin features ni periodo hasta el primer pago aprobado (D24).
        try {
          await SubscriptionModel.create(
            {
              id: subscriptionId,
              tenantId,
              ...subscriptionFieldsFor(plan, { billingCycle: cycle, amount }),
              featuresSnapshot: buildFeaturesSnapshot(plan.slug, []),
              status: "active",
              currentPeriodEnd: null,
              providerSubscriptionId: null,
              pendingPlanId: plan.id,
              pendingProviderSubscriptionId: created.providerSubscriptionId,
              pendingPriceSnapshot: amount,
              pendingBillingCycle: cycle,
            },
            { transaction },
          );
        } catch (error) {
          // La preaprobacion recien creada queda huerfana: se cancela (mejor esfuerzo) y la transaccion hace rollback.
          await cancelOrphanSubscription(created.providerSubscriptionId);
          // Dos altas simultaneas del mismo tenant: la otra gano el `UNIQUE (tenantId)` (el INSERT esperó su commit).
          if (error instanceof UniqueConstraintError) {
            throw conflict("Ya hay una contratacion en curso: reintente en unos instantes");
          }
          throw error;
        }
      } else {
        replacedPending = sub.pendingProviderSubscriptionId;
        if (!activated && isUnpaidAltaSnapshot(sub.featuresSnapshot)) {
          // «Fila sin features» = «alta sin pagar» (D24; `isUnpaidAltaSnapshot`): la fila se apunta al plan elegido ahora (sin
          // features hasta pagar). No hay nada que perder; un plan sin features cae aca tambien, y es inocuo.
          Object.assign(sub, subscriptionFieldsFor(plan, { billingCycle: cycle, amount }), {
            featuresSnapshot: buildFeaturesSnapshot(plan.slug, []),
          });
        }
        // Una fila que nunca se cobro pero SI habilita features es una inmobiliaria bonificada (D45): `planId`, el precio y
        // `featuresSnapshot` no se tocan al iniciar un checkout (no pierde sus features sin pagar). El plan elegido, su precio
        // y su ciclo viven en `pending*`; el primer pago aprobado regraba el snapshot del plan pagado (billing.payments.service).
        sub.pendingPlanId = plan.id;
        sub.pendingProviderSubscriptionId = created.providerSubscriptionId;
        // El precio y el ciclo de ESTE cambio quedan fijados ahora: es lo que se espera en su primer pago.
        sub.pendingPriceSnapshot = amount;
        sub.pendingBillingCycle = cycle;
        try {
          await sub.save({ transaction });
        } catch (error) {
          await cancelOrphanSubscription(created.providerSubscriptionId);
          throw error;
        }
      }

      // Un cambio pendiente anterior que nadie pago queda reemplazado: se cancela en el proveedor (mejor esfuerzo).
      if (replacedPending && replacedPending !== created.providerSubscriptionId) {
        try {
          await provider.cancelSubscription(replacedPending);
        } catch {
          logger?.warn({}, "billing checkout: no se pudo cancelar el cambio pendiente anterior");
        }
      }
      return result.data;
    },

    /**
     * Cancela el cambio pendiente del tenant (D43.5): un prorrateo sin pagar (su link se vence en Mercado Pago) o un cambio
     * programado / regularizacion sin autorizar (se cancela la preaprobacion pendiente). 404 si no hay nada pendiente.
     */
    async cancelPending(): Promise<{ canceled: "proration" | "subscription" }> {
      const tenantId = requireTenantId();
      const { transaction } = requireContext();
      const now = clock.now();

      // Orden de locks: Subscription -> Charge (el mismo del checkout y del webhook).
      const sub = await SubscriptionModel.findOne({
        where: { tenantId },
        lock: transaction.LOCK.UPDATE,
        transaction,
      });
      const charge = await ChargeModel.findOne({
        where: { tenantId, kind: "proration", status: "pending" },
        lock: transaction.LOCK.UPDATE,
        transaction,
      });
      if (charge) {
        charge.status = "canceled";
        charge.canceledAt = now;
        await charge.save({ transaction });
        await expireChargePreference({ provider, clock, logger }, charge.providerPreferenceId);
        return { canceled: "proration" };
      }
      if (!sub || sub.pendingPlanId === null) throw notFound();
      const pendingProviderId = sub.pendingProviderSubscriptionId;
      sub.pendingPlanId = null;
      sub.pendingProviderSubscriptionId = null;
      sub.pendingPriceSnapshot = null;
      sub.pendingBillingCycle = null;
      await sub.save({ transaction });
      if (pendingProviderId) {
        try {
          await provider.cancelSubscription(pendingProviderId);
        } catch {
          logger?.warn(
            {},
            "billing: no se pudo cancelar la preaprobacion pendiente en el proveedor",
          );
        }
      }
      return { canceled: "subscription" };
    },
  };
}

export type CheckoutService = ReturnType<typeof createCheckoutService>;
