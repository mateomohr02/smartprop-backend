import {
  buildMercadoPagoChargeReference,
  ChargeDtoSchema,
  isChargeableAmount,
  ProviderPreferenceSchema,
  type ChargeDto,
  type PlanSlug,
  type ProviderPreference,
} from "@smartprop/shared";
import type { ChargeModel } from "../../db/models/charge.model.js";
import { PaymentModel } from "../../db/models/payment.model.js";
import type { PlanModel } from "../../db/models/plan.model.js";
import {
  MercadoPagoRejectedError,
  MercadoPagoUnavailableError,
  type MercadoPagoClient,
} from "../../integrations/mercadopago/index.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError } from "../../shared/http/errors.js";
import { requireContext } from "../../shared/tenancy/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { buildChargeBackUrls, type BillingConfig } from "./billing.config.js";

/**
 * Pagos unicos con Checkout Pro (D43.1): lo que comparten la configuracion (backoffice), el prorrateo (checkout) y el cron.
 * Nada de esto lee al tenant de un dato externo ni guarda datos del pagador.
 */

export interface ChargePreferenceDeps {
  provider: MercadoPagoClient;
  clock: Clock;
  config: Pick<BillingConfig, "backUrl" | "notificationUrl">;
  logger?: RunnerLogger | undefined;
}

/** 503: Mercado Pago no respondio o rechazo el pedido; NADA se guardo. Mensaje fijo (sin cuerpo ni datos del proveedor). */
export const providerUnavailable = (): CodedError =>
  new CodedError("Servicio no disponible", 503, "SERVICE_UNAVAILABLE");

/**
 * Crea la preferencia de Checkout Pro de un cobro (`POST /checkout/preferences`). El monto es siempre uno que la API calculo
 * del servidor y debe alcanzar el minimo cobrable: un monto menor NUNCA llega al proveedor (ni se trata como bonificado).
 * Si Mercado Pago rechaza o no responde, el error es 503 y el llamador no guarda nada (la transaccion hace rollback).
 * La clave de idempotencia es la del cobro: reintentar el mismo pedido no crea otra preferencia.
 */
export async function createChargePreference(
  deps: ChargePreferenceDeps,
  input: { chargeId: string; title: string; amount: number; expiresAt: Date },
): Promise<ProviderPreference> {
  const { provider, clock, config, logger } = deps;
  if (!isChargeableAmount(input.amount)) {
    throw new CodedError("El monto no alcanza el minimo cobrable", 422, "VALIDATION_ERROR");
  }
  const reference = buildMercadoPagoChargeReference(input.chargeId);
  let created: ProviderPreference;
  try {
    created = await provider.createPreference({
      externalReference: reference,
      title: input.title,
      amount: input.amount,
      currency: "ARS",
      backUrls: buildChargeBackUrls(config.backUrl),
      notificationUrl: config.notificationUrl,
      validFrom: clock.now(),
      expiresAt: input.expiresAt,
      statementDescriptor: "SMARTPROP",
      idempotencyKey: reference,
    });
  } catch (error) {
    if (error instanceof MercadoPagoUnavailableError || error instanceof MercadoPagoRejectedError) {
      logger?.warn({}, "billing: el proveedor no creo la preferencia de pago");
      throw providerUnavailable();
    }
    throw error;
  }
  // Lo que devuelve el proveedor se valida SIEMPRE antes de guardarlo o mostrarlo: https y host de Mercado Pago.
  const checked = ProviderPreferenceSchema.safeParse(created);
  if (!checked.success) {
    logger?.warn({}, "billing: el proveedor devolvio un link de pago invalido");
    throw providerUnavailable();
  }
  return checked.data;
}

/** Vence en Mercado Pago el link de un cobro cancelado o vencido. Mejor esfuerzo: un fallo no revierte nada (el cobro ya esta cerrado). */
export async function expireChargePreference(
  deps: Pick<ChargePreferenceDeps, "provider" | "clock" | "logger">,
  providerPreferenceId: string | null,
): Promise<void> {
  if (providerPreferenceId === null) return;
  try {
    await deps.provider.expirePreference(providerPreferenceId, deps.clock.now());
  } catch {
    deps.logger?.warn({}, "billing: no se pudo vencer la preferencia en el proveedor");
  }
}

/**
 * `Charge` -> DTO del panel y del backoffice. El link de pago (`checkoutUrl`) solo sale mientras el cobro esta `pending` Y su
 * vencimiento NO paso segun el reloj inyectado: un cobro vencido que el cron todavia no cerro no ofrece un link muerto.
 */
export function toChargeDto(
  row: Pick<
    ChargeModel,
    | "id"
    | "kind"
    | "status"
    | "billingCycle"
    | "amount"
    | "currency"
    | "priceVariant"
    | "checkoutUrl"
    | "expiresAt"
    | "paidAt"
    | "createdAt"
  >,
  planSlug: PlanSlug,
  now: Date,
  paymentInProgress = false,
): ChargeDto {
  const linkLive =
    row.status === "pending" &&
    row.checkoutUrl !== null &&
    row.expiresAt !== null &&
    row.expiresAt.getTime() > now.getTime();
  return ChargeDtoSchema.parse({
    id: row.id,
    kind: row.kind,
    status: row.status,
    planSlug,
    billingCycle: row.billingCycle,
    amount: row.amount,
    currency: row.currency,
    priceVariant: row.priceVariant,
    checkoutUrl: linkLive ? row.checkoutUrl : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    paidAt: row.paidAt ? row.paidAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    // Solo un cobro pendiente puede tener un pago en curso (D43.6); en cualquier otro estado el campo se omite.
    ...(row.status === "pending" ? { paymentInProgress } : {}),
  });
}

/**
 * Ids de los cobros (de UN tenant) con un pago `pending` registrado: lo que Mercado Pago informo como `pending` o `in_process`
 * (un ticket de Rapipago o Pago Facil todavia sin acreditar) y el webhook o el cron `billing-pending-poll` guardaron como
 * `Payment` sin aplicar nada. Cuando el pago se aprueba, se rechaza o se cancela, su estado cambia y deja de contar.
 */
export async function chargesWithPendingPayment(
  tenantId: string,
  chargeIds: readonly string[],
): Promise<Set<string>> {
  if (chargeIds.length === 0) return new Set();
  const rows = await PaymentModel.findAll({
    where: { tenantId, chargeId: [...chargeIds], status: "pending" },
    attributes: ["id", "tenantId", "chargeId"],
    transaction: requireContext().transaction,
  });
  return new Set(rows.flatMap((row) => (row.chargeId ? [row.chargeId] : [])));
}

/** Mapa `planId -> slug` de una lista de planes (el DTO lleva el slug, no el id interno). */
export function planSlugById(
  plans: readonly Pick<PlanModel, "id" | "slug">[],
): Map<string, PlanSlug> {
  return new Map(plans.map((plan) => [plan.id, plan.slug]));
}
