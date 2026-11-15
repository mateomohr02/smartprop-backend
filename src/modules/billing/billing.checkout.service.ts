import { randomUUID } from "node:crypto";
import {
  addDays,
  buildFeaturesSnapshot,
  buildMercadoPagoExternalReference,
  CheckoutDtoSchema,
  comparePlans,
  toDayKey,
  type CheckoutDto,
  type CheckoutRequest,
} from "@smartprop/shared";
import { SubscriptionModel } from "../../db/models/subscription.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { UserModel } from "../../db/models/user.model.js";
import { createPlanRepository } from "../../db/repositories/plan.repository.js";
import {
  MercadoPagoRejectedError,
  MercadoPagoUnavailableError,
  type MercadoPagoClient,
} from "../../integrations/mercadopago/index.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, notFound } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { zonedDayStart } from "../metrics/metrics.time.js";
import type { BillingConfig } from "./billing.config.js";
import { subscriptionFieldsFor } from "./billing.plans.js";

export interface CheckoutServiceDeps {
  provider: MercadoPagoClient;
  clock: Clock;
  config: Pick<BillingConfig, "backUrl">;
  logger?: RunnerLogger | undefined;
}

const HOUR_MS = 3_600_000;

/**
 * 503: Mercado Pago no respondio; el panel reintenta. Nada se guardo. El mensaje es el fijo que el manejador de errores
 * deja pasar en un 5xx (el resto se reemplaza por uno generico y se quita el `code`).
 */
const providerUnavailable = (): CodedError =>
  new CodedError("Servicio no disponible", 503, "SERVICE_UNAVAILABLE");

/**
 * Alta de la suscripcion o cambio de plan (`POST /billing/checkout`, P8, UC-12). Solo ARS, solo planes vendibles.
 *  - El `tenantId` sale SOLO de la sesion (contexto del request); el monto sale de `Plan` en la base, nunca del cliente:
 *    el cuerpo solo trae `planSlug` (esquema estricto: un `tenantId` o un precio se rechazan).
 *  - Alta (sin suscripcion): crea la fila SIN features y con el plan pendiente; las features, el periodo y el plan rigen
 *    cuando se CONFIRMA el primer pago (D24), lo que hace el webhook.
 *  - Upgrade: la suscripcion nueva cobra ya y el plan cambia al confirmarse el pago. Downgrade: la suscripcion nueva
 *    empieza el dia siguiente al fin del periodo pagado (D24: el downgrade rige al fin del periodo). En los dos casos
 *    la suscripcion anterior del proveedor se cancela cuando se confirma el primer cobro de la nueva.
 *  - Regularizar un pago vencido: con el tenant en `past_due` o `blocked` se admite el checkout del plan ACTUAL (una
 *    preaprobacion nueva, con el precio vigente de `Plan`); el pago aprobado reactiva segun L11.
 *  - Mercado Pago se llama dentro de la transaccion del request (con tope de tiempo) y ANTES de guardar: si falla, nada se
 *    persiste; si falla el guardado, queda una suscripcion pendiente en Mercado Pago que nadie autoriza ni cobra.
 */
export function createCheckoutService(deps: CheckoutServiceDeps) {
  const { provider, clock, config, logger } = deps;
  const plans = createPlanRepository();

  return {
    async checkout(session: SessionLocals, body: CheckoutRequest): Promise<CheckoutDto> {
      const tenantId = requireTenantId();
      const { transaction } = requireContext();
      const now = clock.now();

      const plan = await plans.findBySlug(body.planSlug);
      if (!plan) {
        throw new CodedError("El plan no existe", 422, "PLAN_NOT_FOUND", [
          { field: "planSlug", message: "El plan no existe" },
        ]);
      }
      if (!plan.isSellable || plan.priceAmount <= 0) {
        throw new CodedError(
          "El plan no esta disponible para contratar",
          422,
          "PLAN_NOT_SELLABLE",
          [{ field: "planSlug", message: "El plan no esta disponible para contratar" }],
        );
      }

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
        );
      }

      const sub = await SubscriptionModel.findOne({
        where: { tenantId },
        lock: transaction.LOCK.UPDATE,
        transaction,
      });
      const activated = sub !== null && sub.providerSubscriptionId !== null;

      let startsAt: Date | null = null;
      if (sub && activated) {
        const current = await plans.findById(sub.planId);
        // Regularizar un pago vencido (P8, D24.6): con la suscripcion en mora o bloqueada se admite el checkout de CUALQUIER plan
        // vendible (el actual, un upgrade o un cambio a otro plan). Crea
        // una preaprobacion nueva y fija su monto con el precio VIGENTE del plan (del servidor); el primer pago aprobado
        // reactiva el tenant (L11). Con la suscripcion al dia, el mismo plan sigue siendo un conflicto.
        const regularizing = tenant.status === "past_due" || tenant.status === "blocked";
        if (current?.slug === plan.slug && !regularizing) {
          throw new CodedError("Ya tiene contratado ese plan", 409, "CONFLICT");
        }
        // Downgrade: la nueva suscripcion cobra recien al terminar el periodo pagado. Vencida, el periodo ya termino: cobra ya.
        if (
          current &&
          !regularizing &&
          comparePlans(plan.slug, current.slug) < 0 &&
          sub.currentPeriodEnd
        ) {
          const first = addDays(sub.currentPeriodEnd, 1);
          if (first > toDayKey(now, tenant.timezone))
            startsAt = zonedDayStart(first, tenant.timezone);
        }
      }

      const user = await UserModel.findOne({
        where: { tenantId, id: session.userId },
        attributes: ["id", "tenantId", "email"],
        transaction,
      });
      if (!user) throw notFound();

      const subscriptionId = sub?.id ?? randomUUID();
      const externalReference = buildMercadoPagoExternalReference(subscriptionId);
      let created;
      try {
        created = await provider.createSubscription({
          externalReference,
          reason: `SmartProp ${plan.name}`,
          amount: plan.priceAmount,
          currency: "ARS",
          payerEmail: user.email,
          backUrl: config.backUrl,
          startsAt,
          idempotencyKey: `${externalReference}:${plan.slug}:${startsAt ? startsAt.toISOString().slice(0, 10) : "now"}:${String(Math.floor(now.getTime() / HOUR_MS))}`,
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
      // Solo https (el panel redirige a esta direccion): si el proveedor devuelve otra cosa, no se guarda ni se usa.
      const dto = CheckoutDtoSchema.safeParse({
        provider: "mercadopago",
        checkoutUrl: created.checkoutUrl,
      });
      if (!dto.success) {
        logger?.warn({}, "billing checkout: el proveedor devolvio una direccion de pago invalida");
        throw providerUnavailable();
      }

      let replacedPending: string | null = null;
      if (!sub) {
        // Alta: sin features ni periodo hasta el primer pago aprobado (D24).
        await SubscriptionModel.create(
          {
            id: subscriptionId,
            tenantId,
            ...subscriptionFieldsFor(plan),
            featuresSnapshot: buildFeaturesSnapshot(plan.slug, []),
            status: "active",
            currentPeriodEnd: null,
            providerSubscriptionId: null,
            pendingPlanId: plan.id,
            pendingProviderSubscriptionId: created.providerSubscriptionId,
            pendingPriceSnapshot: plan.priceAmount,
          },
          { transaction },
        );
      } else {
        replacedPending = sub.pendingProviderSubscriptionId;
        if (!activated) {
          // Nunca se cobro: la fila sigue siendo un alta; se apunta al plan elegido ahora (sin features hasta pagar).
          Object.assign(sub, subscriptionFieldsFor(plan), {
            featuresSnapshot: buildFeaturesSnapshot(plan.slug, []),
          });
        }
        sub.pendingPlanId = plan.id;
        sub.pendingProviderSubscriptionId = created.providerSubscriptionId;
        // El precio de ESTE cambio queda fijado ahora: es el monto que se espera en su primer pago.
        sub.pendingPriceSnapshot = plan.priceAmount;
        await sub.save({ transaction });
      }

      // Un cambio pendiente anterior que nadie pago queda reemplazado: se cancela en el proveedor (mejor esfuerzo).
      if (replacedPending && replacedPending !== created.providerSubscriptionId) {
        try {
          await provider.cancelSubscription(replacedPending);
        } catch {
          logger?.warn({}, "billing checkout: no se pudo cancelar el cambio pendiente anterior");
        }
      }
      return dto.data;
    },
  };
}

export type CheckoutService = ReturnType<typeof createCheckoutService>;
