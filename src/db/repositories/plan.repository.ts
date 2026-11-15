import type { PlanSlug } from "@smartprop/shared";
import { PlanModel } from "../models/plan.model.js";
import { getContext } from "../../shared/tenancy/index.js";

/**
 * Catalogo de planes (M8-02): tabla GLOBAL, solo lectura para `app`. Si hay un contexto abierto se usa SU transaccion
 * (no se pide otra conexion al pool mientras el request retiene una); sin contexto (jobs de lectura, seeds) corre suelta.
 */
export function createPlanRepository() {
  const options = () => {
    const transaction = getContext()?.transaction;
    return transaction ? { transaction } : {};
  };
  return {
    findBySlug(slug: PlanSlug): Promise<PlanModel | null> {
      return PlanModel.findOne({ where: { slug }, ...options() });
    },
    findById(id: string): Promise<PlanModel | null> {
      return PlanModel.findOne({ where: { id }, ...options() });
    },
    /** Todos los planes, del mas bajo al mas alto (orden de `PLAN_SLUGS`: lo resuelve quien llama). */
    listAll(): Promise<PlanModel[]> {
      return PlanModel.findAll({ order: [["priceAmount", "ASC"]], ...options() });
    },
    listSellable(): Promise<PlanModel[]> {
      return PlanModel.findAll({
        where: { isSellable: true },
        order: [["priceAmount", "ASC"]],
        ...options(),
      });
    },
  };
}

export type PlanRepository = ReturnType<typeof createPlanRepository>;
