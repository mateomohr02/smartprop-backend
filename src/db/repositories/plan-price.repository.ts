import type { BillingCycle } from "@smartprop/shared";
import { PlanPriceModel } from "../models/plan-price.model.js";
import { getContext } from "../../shared/tenancy/index.js";

/**
 * Precios por ciclo (D43.4): tabla GLOBAL, solo lectura para `app`. Igual que `createPlanRepository`: con un contexto abierto
 * usa SU transaccion; sin contexto corre suelta.
 */
export function createPlanPriceRepository() {
  const options = () => {
    const transaction = getContext()?.transaction;
    return transaction ? { transaction } : {};
  };
  return {
    /** Precio de un plan en un ciclo, o `null` si no esta cargado. */
    find(planId: string, billingCycle: BillingCycle): Promise<PlanPriceModel | null> {
      return PlanPriceModel.findOne({ where: { planId, billingCycle }, ...options() });
    },
    /** Todos los precios de esos planes. */
    listForPlans(planIds: readonly string[]): Promise<PlanPriceModel[]> {
      if (planIds.length === 0) return Promise.resolve([]);
      return PlanPriceModel.findAll({ where: { planId: [...planIds] }, ...options() });
    },
  };
}

export type PlanPriceRepository = ReturnType<typeof createPlanPriceRepository>;
