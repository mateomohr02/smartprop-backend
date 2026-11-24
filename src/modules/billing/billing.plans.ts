import {
  buildFeaturesSnapshot,
  featuresFromSnapshot,
  toPlanDto,
  type BillingCycle,
  type FeaturesSnapshot,
  type Plan,
  type PlanDto,
  type PlanPriceDto,
} from "@smartprop/shared";
import type { PlanModel } from "../../db/models/plan.model.js";
import type { SubscriptionModel } from "../../db/models/subscription.model.js";

/** Lo que el modulo necesita de un plan (el modelo o una fila ya leida). */
export type PlanRow = Pick<
  PlanModel,
  "id" | "slug" | "name" | "features" | "priceAmount" | "currency" | "billingCycle" | "isSellable"
> &
  Partial<Pick<PlanModel, "setupListAmount" | "setupCallAmount">>;

/**
 * Snapshot de features de un plan (D5, D24): copia de `Plan.features` al contratar o al cambiar de plan. Las features
 * del plan se leen con `featuresFromSnapshot` (tolerante): una clave desconocida o una forma rara no se copia.
 */
export function snapshotFor(plan: Pick<PlanRow, "slug" | "features">): FeaturesSnapshot {
  return buildFeaturesSnapshot(plan.slug, featuresFromSnapshot(plan.features));
}

/**
 * ¿La fila es un alta que nunca se pago? Convencion de D24: el alta se crea SIN features hasta el primer pago aprobado
 * (`featuresSnapshot.features` vacio) y el webhook regraba el snapshot del plan pagado. Una fila que habilita features
 * (por ejemplo una inmobiliaria bonificada, D45) NO es un alta sin pagar: el checkout no la reapunta ni le quita nada.
 * Un plan que no tuviera features cae del lado de «alta sin pagar»: es inocuo (reapuntar una fila que no habilita nada no
 * quita nada a nadie).
 */
export function isUnpaidAltaSnapshot(featuresSnapshot: unknown): boolean {
  return featuresFromSnapshot(featuresSnapshot).length === 0;
}

/**
 * Campos de `Subscription` que dependen del plan: se (re)graban al contratar y al cambiar de plan. Con `price` (D43.4) el
 * precio y el ciclo son los del `PlanPrice` elegido; sin el, los de `Plan` (mensual, como antes).
 */
export function subscriptionFieldsFor(
  plan: PlanRow,
  price?: { billingCycle: BillingCycle; amount: number },
) {
  return {
    planId: plan.id,
    featuresSnapshot: snapshotFor(plan),
    priceSnapshot: price?.amount ?? plan.priceAmount,
    currency: plan.currency,
    billingCycle: price?.billingCycle ?? plan.billingCycle,
  };
}

/**
 * Plan tal como lo ven el panel y el sitio comercial (sin id de base de datos). El arancel de configuracion «en llamada»
 * (`setupCallAmount`) NO sale nunca por aqui: es un precio negociado que solo ve el backoffice (decision del humano). El monto de
 * un cobro ya generado si se muestra (es lo que el dueño debe pagar), pero no el precio de lista contra el que se compara.
 */
export function toPlanDtoFromRow(plan: PlanRow, prices?: readonly PlanPriceDto[]): PlanDto {
  const full: Plan = {
    id: plan.id,
    slug: plan.slug,
    name: plan.name,
    features: featuresFromSnapshot(plan.features),
    priceAmount: plan.priceAmount,
    currency: plan.currency,
    billingCycle: plan.billingCycle,
    isSellable: plan.isSellable,
  };
  const dto = toPlanDto(full);
  return {
    ...dto,
    ...(prices ? { prices: [...prices] } : {}),
    ...(plan.setupListAmount !== undefined ? { setupListAmount: plan.setupListAmount } : {}),
  };
}

type AmountSyncFields = Pick<
  SubscriptionModel,
  | "providerAmountTarget"
  | "providerAmountPrevious"
  | "providerAmountTargetSince"
  | "providerAmountPushed"
>;

/**
 * Montos con que Mercado Pago PUEDE estar cobrando la preaprobacion vigente mientras la marca del monto esta activa y dentro del
 * tope de `maxDays` (el que se cobraba antes de la marca y TODOS los que se empujaron con un PUT, incluso uno aun en vuelo cuando
 * otro upgrade cambio el objetivo). Sin marca, fuera del tope o sin fecha: ninguno. No incluye `priceSnapshot`: lo suma quien llama.
 */
export function acceptablePreviousAmounts(
  sub: Pick<
    SubscriptionModel,
    | "providerAmountTarget"
    | "providerAmountPrevious"
    | "providerAmountTargetSince"
    | "providerAmountPushed"
  >,
  now: Date,
  maxDays: number,
): number[] {
  if (sub.providerAmountTarget === null || sub.providerAmountTargetSince === null) return [];
  if (now.getTime() - sub.providerAmountTargetSince.getTime() > maxDays * 86_400_000) return [];
  return [
    ...(sub.providerAmountPrevious === null ? [] : [sub.providerAmountPrevious]),
    ...(sub.providerAmountPushed ?? []),
  ];
}

/**
 * Pone la marca de sincronizacion del monto de la preaprobacion (D43.5, migracion 056) tras un upgrade: `target` es el monto
 * nuevo que debe quedar en Mercado Pago y `previousPrice` el que se cobraba hasta ahora (el `priceSnapshot` ANTES del cambio).
 * Con una marca ya activa (otro upgrade antes de lograr sincronizar) se conservan el monto previo y la fecha mas viejos: es lo
 * que Mercado Pago todavia puede estar cobrando.
 */
export function markProviderAmountSync(
  sub: AmountSyncFields,
  input: { previousPrice: number; target: number; now: Date },
): void {
  const active = sub.providerAmountTarget !== null;
  sub.providerAmountPrevious =
    active && sub.providerAmountPrevious !== null
      ? sub.providerAmountPrevious
      : input.previousPrice;
  sub.providerAmountTargetSince =
    active && sub.providerAmountTargetSince !== null ? sub.providerAmountTargetSince : input.now;
  sub.providerAmountTarget = input.target;
  // Lo ya empujado sigue siendo un monto que Mercado Pago puede cobrar: solo se vacia al nacer una marca nueva.
  if (!active) sub.providerAmountPushed = null;
}

/** Limpia la marca (sincronizado, o la preaprobacion ya es otra y nacio con su monto). */
export function clearProviderAmountSync(sub: AmountSyncFields): void {
  sub.providerAmountTarget = null;
  sub.providerAmountPrevious = null;
  sub.providerAmountTargetSince = null;
  sub.providerAmountPushed = null;
}
