import { randomUUID } from "node:crypto";
import {
  ADMIN_AUDIT_ACTIONS,
  AdminPlanListDtoSchema,
  ChargeDtoSchema,
  ChargeListDtoSchema,
  DEFAULT_BILLING_CYCLE,
  isChargeableAmount,
  setupLinkTtlHours,
  type ChargeDto,
  type AdminPlanListDto,
  type ChargeListDto,
  type PlanPriceDto,
  type PlanSlug,
  type CreateSetupChargeRequest,
  type WaiveSetupRequest,
} from "@smartprop/shared";
import { ChargeModel } from "../../db/models/charge.model.js";
import { PlanModel } from "../../db/models/plan.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { createPlanPriceRepository } from "../../db/repositories/plan-price.repository.js";
import { createPlanRepository } from "../../db/repositories/plan.repository.js";
import type { MercadoPagoClient } from "../../integrations/mercadopago/index.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, notFound } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { isUuid, requireContext } from "../../shared/tenancy/index.js";
import { auditAdmin } from "../admin/admin.audit.js";
import {
  chargesWithPendingPayment,
  createChargePreference,
  expireChargePreference,
  planSlugById,
  toChargeDto,
} from "./billing.charges.js";
import type { BillingConfig } from "./billing.config.js";

export interface SetupServiceDeps {
  provider: MercadoPagoClient;
  clock: Clock;
  config: Pick<BillingConfig, "backUrl" | "notificationUrl">;
  logger?: RunnerLogger | undefined;
}

const HOUR_MS = 3_600_000;

const staleSetup = (): CodedError =>
  new CodedError(
    "La configuracion cambio mientras se procesaba el pedido: reintente",
    409,
    "CONFLICT",
  );

/** Ciclo con el que se registra un cobro de configuracion: el de contratacion por defecto (el ciclo real se elige en el alta). */
const SETUP_CYCLE = DEFAULT_BILLING_CYCLE;

/**
 * Cobro de la configuracion del sitio (D14, D43.2), lado del BACKOFFICE. Corre en el contexto del SUPERADMIN del request (D26):
 * lee `Charge` (D20) y escribe SOLO configuracion (`setup`): inserta un cobro `pending` o `waived` y pasa un `pending` a
 * `canceled`/`waived` (politicas y trigger de la migracion 055). Nunca lee leads ni contactos.
 *  - El superadmin elige plan y variante, NUNCA el monto: sale de `Plan.setupListAmount`/`setupCallAmount` del servidor. Un
 *    plan inexistente, no vendible, sin precio mensual en `PlanPrice` o con arancel 0 o bajo el minimo cobrable es 422.
 *  - Un solo cobro de configuracion activo por tenant: generar otro cancela el anterior (y vence su link en Mercado Pago).
 *    Si la configuracion ya esta pagada o bonificada, 409.
 *  - Bonificar deja el motivo SOLO en `Charge.waivedReason`; el `AuditLog` lleva la accion y los ids, nunca el texto libre.
 * Un tenant inexistente responde 404; uno dado de baja (`canceled`/`purged`), 409.
 * Orden de locks: Tenant (`FOR NO KEY UPDATE`) -> Charge de configuracion (`FOR UPDATE`). El webhook de un pago de configuracion bloquea solo ese
 * `Charge`, asi que regenerar o bonificar espera a que el pago termine y despues ve el cobro ya `paid` (409): nunca se audita ni
 * se crea nada sobre un cobro que se pago mientras tanto. Cada cambio de estado verifica que afecto una fila.
 */
export function createSetupService(deps: SetupServiceDeps) {
  const { provider, clock, config, logger } = deps;
  const prices = createPlanPriceRepository();
  const planRepository = createPlanRepository();

  /**
   * El tenant objetivo (404 si no existe). `lock` lo bloquea (`FOR NO KEY UPDATE`, que no choca con el `FOR KEY SHARE` que toma el INSERT de un `Payment` del webhook: con `FOR UPDATE` se interbloqueaba con el): dos pedidos del superadmin sobre el mismo tenant se
   * serializan y el segundo ve lo que dejo el primero (un solo cobro de configuracion activo).
   */
  async function requireTenant(tenantId: string, lock = false): Promise<TenantModel> {
    if (!isUuid(tenantId)) throw notFound();
    const tenant = await TenantModel.findOne({
      where: { id: tenantId },
      attributes: ["id", "status", "timezone"],
      ...(lock ? { lock: requireContext().transaction.LOCK.NO_KEY_UPDATE } : {}),
      transaction: requireContext().transaction,
    });
    if (!tenant) throw notFound();
    return tenant;
  }

  /**
   * Los cobros de configuracion del tenant, con los PENDIENTES bloqueados (`FOR UPDATE`). El bloqueo va aparte de la lectura
   * porque `SELECT ... FOR UPDATE` exige ademas la politica de UPDATE del superadmin, que solo ve los `pending`: un cobro ya
   * `paid` o `waived` no volveria en esa consulta y pareceria que no hay configuracion cerrada. La lectura posterior (otra
   * sentencia, READ COMMITTED) ve lo que un webhook confirmo mientras se esperaba el bloqueo.
   */
  async function lockedSetupCharges(tenantId: string): Promise<ChargeModel[]> {
    const { transaction } = requireContext();
    await ChargeModel.findAll({
      where: { tenantId, kind: "setup", status: "pending" },
      attributes: ["id", "tenantId"],
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    return ChargeModel.findAll({ where: { tenantId, kind: "setup" }, transaction });
  }

  function assertActive(tenant: TenantModel): void {
    if (tenant.status === "canceled" || tenant.status === "purged") {
      throw new CodedError(
        "La inmobiliaria esta dada de baja: no admite una configuracion nueva",
        409,
        "INVALID_TRANSITION",
      );
    }
  }

  async function slugs(): Promise<Map<string, PlanSlug>> {
    return planSlugById(await PlanModel.findAll({ attributes: ["id", "slug"] }));
  }

  return {
    async create(
      actor: SessionLocals,
      tenantId: string,
      body: CreateSetupChargeRequest,
    ): Promise<ChargeDto> {
      const tenant = await requireTenant(tenantId, true);
      assertActive(tenant);
      const { transaction } = requireContext();
      const now = clock.now();

      const plan = await PlanModel.findOne({ where: { id: body.planId }, transaction });
      if (!plan) {
        throw new CodedError("El plan no existe", 422, "PLAN_NOT_FOUND", [
          { field: "planId", message: "El plan no existe" },
        ]);
      }
      if (!plan.isSellable) {
        throw new CodedError(
          "El plan no esta disponible para contratar",
          422,
          "PLAN_NOT_SELLABLE",
          [{ field: "planId", message: "El plan no esta disponible para contratar" }],
        );
      }
      const monthly = await prices.find(plan.id, SETUP_CYCLE);
      if (!monthly || monthly.amount <= 0) {
        throw new CodedError(
          "El plan no esta disponible para contratar",
          422,
          "PLAN_NOT_SELLABLE",
          [{ field: "planId", message: "El plan no tiene precio de suscripcion cargado" }],
        );
      }
      // El monto lo decide el servidor (D43.2). Sin arancel cargado (0) o bajo el minimo cobrable: no hay link.
      const amount = body.variant === "call" ? plan.setupCallAmount : plan.setupListAmount;
      if (!isChargeableAmount(amount)) {
        throw new CodedError(
          "El plan no tiene un arancel de configuracion cobrable",
          422,
          "VALIDATION_ERROR",
          [{ field: "planId", message: "El plan no tiene arancel de configuracion cargado" }],
        );
      }

      const existing = await lockedSetupCharges(tenantId);
      if (existing.some((row) => row.status === "paid" || row.status === "waived")) {
        throw new CodedError("La configuracion ya esta pagada o bonificada", 409, "CONFLICT");
      }

      const chargeId = randomUUID();
      const expiresAt = new Date(now.getTime() + setupLinkTtlHours(body.variant) * HOUR_MS);
      // Primero Mercado Pago: si falla (503), no se cancelo ni guardo nada (el pedido hace rollback).
      const preference = await createChargePreference(
        { provider, clock, config, logger },
        {
          chargeId,
          title: `SmartProp - Configuracion del sitio (${plan.name})`,
          amount,
          expiresAt,
        },
      );
      // Generar otro cancela el anterior (el indice unico admite un solo `setup` pendiente).
      const previous = existing.filter((row) => row.status === "pending");
      let row: ChargeModel;
      try {
        for (const old of previous) {
          const [updated] = await ChargeModel.update(
            { status: "canceled", canceledAt: now },
            { where: { tenantId, id: old.id, status: "pending" }, transaction },
          );
          if (updated === 0) throw staleSetup();
        }
        row = await ChargeModel.create(
          {
            id: chargeId,
            tenantId,
            kind: "setup",
            status: "pending",
            planId: plan.id,
            billingCycle: SETUP_CYCLE,
            amount,
            currency: "ARS",
            priceVariant: body.variant,
            providerPreferenceId: preference.providerPreferenceId,
            checkoutUrl: preference.checkoutUrl,
            expiresAt,
            createdByUserId: actor.userId,
            createdAt: now,
          },
          { transaction },
        );
        await auditAdmin(actor, {
          action: ADMIN_AUDIT_ACTIONS.setupChargeCreate,
          entity: "Charge",
          entityId: chargeId,
          // Solo ids y etiquetas tecnicas: ni el monto ni el link.
          after: {
            affectedTenantId: tenantId,
            kind: "setup",
            variant: body.variant,
            status: "pending",
          },
        });
      } catch (error) {
        // El guardado fallo (rollback): el link recien creado no debe poder pagarse.
        await expireChargePreference({ provider, clock, logger }, preference.providerPreferenceId);
        throw error;
      }
      // El link anterior se vence en Mercado Pago (mejor esfuerzo: el cobro ya esta cancelado en la base).
      for (const old of previous) {
        await expireChargePreference({ provider, clock, logger }, old.providerPreferenceId);
      }
      return toChargeDto(row, plan.slug, now);
    },

    /**
     * Bonifica la configuracion (D43.2, pilotos o acuerdos). Con un cobro pendiente lo pasa a `waived`; sin cobro registra uno
     * `waived` del plan vendible mas bajo (precio de lista, `amount` = lo bonificado). 409 si ya esta pagada o bonificada.
     */
    async waive(
      actor: SessionLocals,
      tenantId: string,
      body: WaiveSetupRequest,
    ): Promise<ChargeDto> {
      const tenant = await requireTenant(tenantId, true);
      assertActive(tenant);
      const { transaction } = requireContext();
      const now = clock.now();

      const existing = await lockedSetupCharges(tenantId);
      if (existing.some((row) => row.status === "paid" || row.status === "waived")) {
        throw new CodedError("La configuracion ya esta pagada o bonificada", 409, "CONFLICT");
      }
      const pending = existing.find((row) => row.status === "pending");
      let chargeId: string;
      let planId: string;
      let toExpire: string | null = null;
      if (pending) {
        const [updated] = await ChargeModel.update(
          { status: "waived", waivedReason: body.reason },
          { where: { tenantId, id: pending.id, status: "pending" }, transaction },
        );
        // Si el cobro ya no esta pendiente (se pago), no se bonifica ni se audita.
        if (updated === 0) throw staleSetup();
        chargeId = pending.id;
        planId = pending.planId;
        toExpire = pending.providerPreferenceId;
      } else {
        const sellable = await PlanModel.findAll({
          where: { isSellable: true },
          order: [["priceAmount", "ASC"]],
          limit: 1,
          transaction,
        });
        const plan = sellable[0];
        if (!plan) {
          throw new CodedError("No hay un plan vendible", 422, "PLAN_NOT_SELLABLE");
        }
        chargeId = randomUUID();
        planId = plan.id;
        await ChargeModel.create(
          {
            id: chargeId,
            tenantId,
            kind: "setup",
            status: "waived",
            planId: plan.id,
            billingCycle: SETUP_CYCLE,
            amount: plan.setupListAmount,
            currency: "ARS",
            priceVariant: "list",
            waivedReason: body.reason,
            createdByUserId: actor.userId,
            createdAt: now,
          },
          { transaction },
        );
      }
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.setupWaive,
        entity: "Charge",
        entityId: chargeId,
        // Sin el motivo (texto libre): vive solo en `Charge.waivedReason`.
        after: { affectedTenantId: tenantId, kind: "setup", status: "waived" },
      });
      if (toExpire) await expireChargePreference({ provider, clock, logger }, toExpire);
      const row = await ChargeModel.findOne({ where: { tenantId, id: chargeId }, transaction });
      if (!row) throw notFound();
      const slug = (await slugs()).get(planId);
      if (!slug) throw notFound();
      return toChargeDto(row, slug, now);
    },

    /** Cobros del tenant (configuracion y prorrateos), el mas nuevo primero. */
    async list(tenantId: string): Promise<ChargeListDto> {
      await requireTenant(tenantId);
      const rows = await ChargeModel.findAll({
        where: { tenantId },
        order: [["createdAt", "DESC"]],
        transaction: requireContext().transaction,
      });
      const bySlug = await slugs();
      const now = clock.now();
      const inProgress = await chargesWithPendingPayment(
        tenantId,
        rows.filter((row) => row.status === "pending").map((row) => row.id),
      );
      return ChargeListDtoSchema.parse({
        items: rows.flatMap((row) => {
          const slug = bySlug.get(row.planId);
          return slug
            ? [ChargeDtoSchema.parse(toChargeDto(row, slug, now, inProgress.has(row.id)))]
            : [];
        }),
      });
    },

    /**
     * Planes para el backoffice (`GET /admin/plans`): con el `id` que pide `CreateSetupChargeRequest.planId` y los DOS aranceles
     * de configuracion, incluido el «en llamada», que el panel del tenant nunca recibe. Catalogo global (sin datos de tenant).
     */
    async plans(): Promise<AdminPlanListDto> {
      const all = await planRepository.listAll();
      const byPlan = new Map<string, PlanPriceDto[]>();
      for (const row of await prices.listForPlans(all.map((plan) => plan.id))) {
        const list = byPlan.get(row.planId) ?? [];
        list.push({ billingCycle: row.billingCycle, amount: row.amount, currency: row.currency });
        byPlan.set(row.planId, list);
      }
      return AdminPlanListDtoSchema.parse({
        items: all.map((plan) => ({
          id: plan.id,
          slug: plan.slug,
          name: plan.name,
          isSellable: plan.isSellable,
          currency: plan.currency,
          setupListAmount: plan.setupListAmount,
          setupCallAmount: plan.setupCallAmount,
          prices: byPlan.get(plan.id) ?? [],
        })),
      });
    },
  };
}

export type SetupService = ReturnType<typeof createSetupService>;
