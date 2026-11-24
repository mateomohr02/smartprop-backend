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

/** Plan tal como lo ven el panel y el sitio comercial (sin id de base de datos). */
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
    ...(plan.setupCallAmount !== undefined ? { setupCallAmount: plan.setupCallAmount } : {}),
  };
}
