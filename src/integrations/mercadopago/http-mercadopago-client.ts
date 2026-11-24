import {
  decimalAmountToMinorUnits,
  MercadoPagoCheckoutUrlSchema,
  normalizeMercadoPagoPaymentStatus,
  MAX_BILLING_AMOUNT,
  ProviderIdSchema,
  ProviderPaymentSchema,
  ProviderPreferenceSchema,
  ProviderSubscriptionSchema,
  type ProviderPayment,
  type ProviderPreference,
  type ProviderSubscription,
  type ProviderSubscriptionStatus,
} from "@smartprop/shared";
import { z } from "zod";
import {
  MercadoPagoRejectedError,
  MercadoPagoUnavailableError,
  type CreateProviderPreferenceInput,
  type CreateProviderSubscriptionInput,
  type CreatedProviderSubscription,
  type MercadoPagoClient,
  type ProviderPaymentKind,
  type SearchProviderPaymentsInput,
} from "./mercadopago-client.js";

/** Raiz de la API de Mercado Pago. Solo `fetch` hacia aca; las pruebas inyectan `fetchImpl` y nunca la tocan. */
export const MERCADOPAGO_API_URL = "https://api.mercadopago.com";

export interface HttpMercadoPagoOptions {
  /** Access token de la cuenta (`MP_ACCESS_TOKEN`). Nunca se registra ni viaja en un error. */
  accessToken: string;
  /** Solo para apuntar al servidor de fakes en E2E; por defecto la API real. */
  baseUrl?: string;
  /** Tope de cada pedido (ms). */
  timeoutMs?: number;
  /** Solo pruebas: reemplaza `fetch`. */
  fetchImpl?: typeof fetch;
  /**
   * `MP_COLLECTOR_ID`: el id de la cuenta vendedora de SmartProp. Si se define, un pago de `/v1/payments` (consulta y busqueda) solo
   * se acepta si su `collector_id` es ese Y su `operation_type` es `regular_payment` o `recurring_payment`; cualquier otro (la
   * cuenta de otro vendedor, una transferencia, un retiro) se descarta como si no existiera y se avisa con `onPolicyReject`.
   * No alcanza a `/authorized_payments`, cuyo cuerpo no trae esos campos.
   */
  collectorId?: string;
  /** Aviso (sin datos del pago) de un pago descartado por `collectorId`; lo usa el cableado para alertar al equipo. */
  onPolicyReject?: (reason: "collector" | "operation_type") => void;
}

/** Tipos de operacion de un cobro de SmartProp en `/v1/payments`: un pago comun del checkout y un cobro de la preaprobacion. */
export const VALID_OPERATION_TYPES: ReadonlySet<string> = new Set([
  "regular_payment",
  "recurring_payment",
]);

/**
 * Monto en la unidad minima (entero de centavos) -> numero decimal de la API de Mercado Pago, SIN aritmetica de punto flotante
 * acumulada: se arma el texto exacto `<pesos>.<centavos con 2 digitos>` desde enteros y se parsea una sola vez. El resultado es el
 * doble mas cercano al decimal, y `JSON.stringify` lo imprime con la representacion mas corta que vuelve al mismo valor
 * (`111100` -> `1111`, `111150` -> `1111.5`, `1` -> `0.01`): nunca un `1111.4999999`. Lanza si no es un entero entre 0 y el tope.
 */
export function minorUnitsToDecimal(amount: number): number {
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_BILLING_AMOUNT) {
    throw new RangeError("El monto debe ser un entero en la unidad minima");
  }
  const whole = Math.trunc(amount / 100);
  const cents = amount - whole * 100;
  return Number(`${String(whole)}.${String(cents).padStart(2, "0")}`);
}

/** Fecha en el formato de las preferencias de Mercado Pago: ISO con milisegundos y desplazamiento explicito (UTC). */
export function toPreferenceDate(date: Date): string {
  return date.toISOString().replace("Z", "+00:00");
}

/**
 * PUNTO UNICO de validacion de los links que devuelve Mercado Pago (`init_point`): https, sin usuario, clave ni puerto, y host
 * de Mercado Pago (`MercadoPagoCheckoutUrlSchema` de `@smartprop/shared`). Un link que no cumple NO se devuelve ni se guarda:
 * se trata como respuesta inutilizable (`MercadoPagoUnavailableError`). Nunca se usa `sandbox_init_point`.
 */
function checkoutUrlOrThrow(value: string): string {
  const parsed = MercadoPagoCheckoutUrlSchema.safeParse(value);
  if (!parsed.success) throw new MercadoPagoUnavailableError();
  return parsed.data;
}

/**
 * Implementacion REAL. Solo se construye con credenciales (`createMercadoPagoClient`) y NUNCA corre en las pruebas
 * (ahi se inyecta `fetchImpl` contra respuestas fijas o se usa el falso).
 *
 * - Un intento por llamada, sin seguir redirecciones; timeout acotado.
 * - 404 -> `null`; 429 y 5xx, red, timeout y cuerpo que no es JSON -> `MercadoPagoUnavailableError` (se reintenta);
 *   otro 4xx -> `MercadoPagoRejectedError`. El error nunca lleva el cuerpo, el token ni la URL con datos.
 * - Todo lo que sale ya esta normalizado con `@smartprop/shared`: montos enteros (`decimalAmountToMinorUnits`), solo ARS,
 *   estados propios (`normalizeMercadoPagoPaymentStatus`). Un pago en otra moneda o con forma inesperada es `null`.
 * - Las formas de respuesta siguen la documentacion publica de Mercado Pago (`/v1/payments`, `/authorized_payments`,
 *   `/preapproval`); hay que confirmarlas contra el sandbox del alumno antes de cobrar (ver el informe de M8-03).
 */
export class HttpMercadoPagoClient implements MercadoPagoClient {
  private readonly accessToken: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly policy: PaymentPolicy;

  constructor(options: HttpMercadoPagoOptions) {
    if (options.accessToken.length === 0) throw new Error("Mercado Pago: falta el access token");
    this.accessToken = options.accessToken;
    this.baseUrl = (options.baseUrl ?? MERCADOPAGO_API_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.policy = {
      ...(options.collectorId ? { collectorId: options.collectorId } : {}),
      ...(options.onPolicyReject ? { onReject: options.onPolicyReject } : {}),
    };
  }

  private async request(
    method: "GET" | "POST" | "PUT",
    path: string,
    options: { body?: unknown; idempotencyKey?: string } = {},
  ): Promise<unknown | null> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          Accept: "application/json",
          ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(options.idempotencyKey ? { "X-Idempotency-Key": options.idempotencyKey } : {}),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // Timeout, corte de red o redireccion: el motivo puede traer la URL o el token, asi que no se propaga.
      throw new MercadoPagoUnavailableError();
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      throw new MercadoPagoUnavailableError();
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new MercadoPagoRejectedError(response.status);
    }
    try {
      return await response.json();
    } catch {
      throw new MercadoPagoUnavailableError();
    }
  }

  async createSubscription(
    input: CreateProviderSubscriptionInput,
  ): Promise<CreatedProviderSubscription> {
    const body = await this.request("POST", "/preapproval", {
      idempotencyKey: input.idempotencyKey,
      body: {
        reason: input.reason,
        external_reference: input.externalReference,
        payer_email: input.payerEmail,
        back_url: input.backUrl,
        status: "pending",
        ...(input.notificationUrl ? { notification_url: input.notificationUrl } : {}),
        auto_recurring: {
          // Frecuencia del ciclo contratado (D43.4): 1, 3, 6 o 12 meses.
          frequency: input.frequencyMonths ?? 1,
          frequency_type: "months",
          // Entero en centavos -> decimal de la API (2 decimales exactos, sin acumular punto flotante).
          transaction_amount: minorUnitsToDecimal(input.amount),
          currency_id: input.currency,
          ...(input.startsAt ? { start_date: input.startsAt.toISOString() } : {}),
        },
      },
    });
    const parsed = CreatedSchema.safeParse(body);
    if (!parsed.success) throw new MercadoPagoUnavailableError();
    return {
      providerSubscriptionId: parsed.data.id,
      checkoutUrl: checkoutUrlOrThrow(parsed.data.init_point),
    };
  }

  async createPreference(input: CreateProviderPreferenceInput): Promise<ProviderPreference> {
    const successIsHttps = input.backUrls.success.startsWith("https://");
    const body = await this.request("POST", "/checkout/preferences", {
      idempotencyKey: input.idempotencyKey,
      // Sin `binary_mode`: Checkout Pro admite medios offline y pagos pendientes o en proceso (D43.6).
      body: {
        items: [
          {
            title: input.title,
            quantity: 1,
            unit_price: minorUnitsToDecimal(input.amount),
            currency_id: input.currency,
          },
        ],
        external_reference: input.externalReference,
        back_urls: input.backUrls,
        // `auto_return` exige `back_urls.success` https: con otra cosa no se manda.
        ...(successIsHttps ? { auto_return: "approved" } : {}),
        ...(input.notificationUrl ? { notification_url: input.notificationUrl } : {}),
        ...(input.payerEmail ? { payer: { email: input.payerEmail } } : {}),
        ...(input.statementDescriptor ? { statement_descriptor: input.statementDescriptor } : {}),
        expires: true,
        expiration_date_from: toPreferenceDate(input.validFrom),
        expiration_date_to: toPreferenceDate(input.expiresAt),
        // El ticket de los medios offline vence a lo sumo con el link.
        date_of_expiration: toPreferenceDate(input.expiresAt),
      },
    });
    const parsed = PreferenceCreatedSchema.safeParse(body);
    if (!parsed.success) throw new MercadoPagoUnavailableError();
    // SOLO `init_point` (nunca `sandbox_init_point`): las credenciales de prueba tambien devuelven `init_point`.
    const result = ProviderPreferenceSchema.safeParse({
      providerPreferenceId: parsed.data.id,
      checkoutUrl: parsed.data.init_point,
    });
    if (!result.success) throw new MercadoPagoUnavailableError();
    return result.data;
  }

  async expirePreference(id: string, at: Date): Promise<void> {
    if (!PROVIDER_ID.safeParse(id).success) return;
    await this.request("PUT", `/checkout/preferences/${encodeURIComponent(id)}`, {
      body: { expires: true, expiration_date_to: toPreferenceDate(at) },
    });
  }

  async updateSubscriptionAmount(id: string, amount: number, currency: "ARS"): Promise<void> {
    if (!PROVIDER_ID.safeParse(id).success) {
      throw new MercadoPagoRejectedError(400);
    }
    const body = await this.request("PUT", `/preapproval/${encodeURIComponent(id)}`, {
      body: {
        auto_recurring: {
          transaction_amount: minorUnitsToDecimal(amount),
          currency_id: currency,
        },
      },
    });
    // 404 = la preaprobacion ya no existe en Mercado Pago: no hay nada que actualizar, y reintentar no ayuda.
    if (body === null) throw new MercadoPagoRejectedError(404);
  }

  async getPayment(id: string, kind: ProviderPaymentKind): Promise<ProviderPayment | null> {
    if (!PROVIDER_ID.safeParse(id).success) return null;
    const path =
      kind === "payment"
        ? `/v1/payments/${encodeURIComponent(id)}`
        : `/authorized_payments/${encodeURIComponent(id)}`;
    const body = await this.request("GET", path);
    if (body === null) return null;
    return kind === "payment" ? toProviderPayment(body, this.policy) : toAuthorizedPayment(body);
  }

  async getSubscription(id: string): Promise<ProviderSubscription | null> {
    if (!PROVIDER_ID.safeParse(id).success) return null;
    const body = await this.request("GET", `/preapproval/${encodeURIComponent(id)}`);
    if (body === null) return null;
    return toProviderSubscription(body);
  }

  async cancelSubscription(id: string): Promise<void> {
    if (!PROVIDER_ID.safeParse(id).success) return;
    await this.request("PUT", `/preapproval/${encodeURIComponent(id)}`, {
      body: { status: "cancelled" },
    });
  }

  async searchPayments(input: SearchProviderPaymentsInput): Promise<ProviderPayment[]> {
    const query = new URLSearchParams({
      external_reference: input.externalReference,
      sort: "date_created",
      criteria: "asc",
      begin_date: input.since.toISOString(),
      end_date: "NOW",
    });
    const body = await this.request("GET", `/v1/payments/search?${query.toString()}`);
    const parsed = SearchSchema.safeParse(body);
    if (!parsed.success) throw new MercadoPagoUnavailableError();
    const out: ProviderPayment[] = [];
    for (const item of parsed.data.results) {
      const payment = toProviderPayment(item, this.policy);
      if (payment) out.push(payment);
    }
    return out;
  }
}

/* ---------------------------------------------------------------------------------------------------------
 * Normalizacion de las respuestas (formas de la documentacion publica de Mercado Pago).
 * ------------------------------------------------------------------------------------------------------- */

const PROVIDER_ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

const CreatedSchema = z.object({ id: ProviderIdSchema, init_point: z.string().max(2048) });
const PreferenceCreatedSchema = z.object({
  id: ProviderIdSchema,
  init_point: z.string().max(2048),
});
const SearchSchema = z.object({ results: z.array(z.unknown()).max(500) });

const optionalId = z.union([z.string(), z.number()]).nullish();

interface PaymentPolicy {
  collectorId?: string;
  onReject?: (reason: "collector" | "operation_type") => void;
}

const RawPaymentSchema = z.object({
  id: z.union([z.string(), z.number()]),
  collector_id: optionalId,
  operation_type: z.string().nullish(),
  status: z.string(),
  transaction_amount: z.number(),
  /** Lo devuelto al pagador (reembolso parcial o total): un `approved` con esto > 0 ya no es plata cobrada completa. */
  transaction_amount_refunded: z.number().nullish(),
  currency_id: z.string(),
  external_reference: z.string().nullish(),
  date_created: z.string(),
  date_approved: z.string().nullish(),
  metadata: z.object({ preapproval_id: optionalId }).partial().nullish(),
  point_of_interaction: z
    .object({
      transaction_data: z.object({ subscription_id: optionalId }).partial().nullish(),
    })
    .partial()
    .nullish(),
});

const RawAuthorizedPaymentSchema = z.object({
  id: z.union([z.string(), z.number()]),
  preapproval_id: optionalId,
  transaction_amount: z.number(),
  currency_id: z.string(),
  external_reference: z.string().nullish(),
  date_created: z.string(),
  payment: z
    .object({
      id: z.union([z.string(), z.number()]).nullish(),
      status: z.string().nullish(),
      transaction_amount_refunded: z.number().nullish(),
      date_approved: z.string().nullish(),
    })
    .nullish(),
});

const RawSubscriptionSchema = z.object({
  id: z.union([z.string(), z.number()]),
  status: z.string(),
  external_reference: z.string().nullish(),
  next_payment_date: z.string().nullish(),
  auto_recurring: z.object({ transaction_amount: z.number(), currency_id: z.string() }),
});

const iso = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : new Date(time).toISOString();
};

const idOrNull = (value: string | number | null | undefined): string | null =>
  value === null || value === undefined ? null : String(value);

function toProviderPayment(raw: unknown, policy: PaymentPolicy = {}): ProviderPayment | null {
  const parsed = RawPaymentSchema.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data;
  if (policy.collectorId !== undefined) {
    if (idOrNull(p.collector_id) !== policy.collectorId) {
      policy.onReject?.("collector");
      return null;
    }
    if (!VALID_OPERATION_TYPES.has(p.operation_type ?? "")) {
      policy.onReject?.("operation_type");
      return null;
    }
  }
  const normalized = normalizeMercadoPagoPaymentStatus(p.status);
  // Un pago `approved` con una devolucion (parcial o total) NO es una cobranza completa: se informa `refunded` y nunca se aplica
  // (D24: solo un aprobado cambia estados). Asi un reembolso previo al primer aviso no extiende el periodo ni paga un cobro.
  const status =
    normalized === "approved" && (p.transaction_amount_refunded ?? 0) > 0 ? "refunded" : normalized;
  const amount = decimalAmountToMinorUnits(p.transaction_amount);
  const createdAt = iso(p.date_created);
  if (status === null || amount === null || createdAt === null) return null;
  const result = ProviderPaymentSchema.safeParse({
    providerPaymentId: idOrNull(p.id),
    status,
    amount,
    currency: p.currency_id,
    externalReference: p.external_reference ?? null,
    providerSubscriptionId:
      idOrNull(p.point_of_interaction?.transaction_data?.subscription_id) ??
      idOrNull(p.metadata?.preapproval_id),
    createdAt,
    approvedAt: iso(p.date_approved),
  });
  return result.success ? result.data : null;
}

/**
 * Cobro recurrente: el estado sale del pago real que lo respalda (`payment.status`). Un cobro sin pago asociado esta
 * pendiente: el estado del propio cobro NO se usa nunca para aprobar. El id es el del pago real si existe.
 */
function toAuthorizedPayment(raw: unknown): ProviderPayment | null {
  const parsed = RawAuthorizedPaymentSchema.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data;
  const normalized = normalizeMercadoPagoPaymentStatus(p.payment?.status ?? "pending");
  const status =
    normalized === "approved" && (p.payment?.transaction_amount_refunded ?? 0) > 0
      ? "refunded"
      : normalized;
  const amount = decimalAmountToMinorUnits(p.transaction_amount);
  const createdAt = iso(p.date_created);
  if (status === null || amount === null || createdAt === null) return null;
  const result = ProviderPaymentSchema.safeParse({
    providerPaymentId: idOrNull(p.payment?.id) ?? `ap_${String(p.id)}`,
    status,
    amount,
    currency: p.currency_id,
    externalReference: p.external_reference ?? null,
    providerSubscriptionId: idOrNull(p.preapproval_id),
    createdAt,
    approvedAt: iso(p.payment?.date_approved),
  });
  return result.success ? result.data : null;
}

const SUBSCRIPTION_STATUS: Readonly<Record<string, ProviderSubscriptionStatus>> = {
  pending: "pending",
  authorized: "authorized",
  paused: "paused",
  cancelled: "cancelled",
};

function toProviderSubscription(raw: unknown): ProviderSubscription | null {
  const parsed = RawSubscriptionSchema.safeParse(raw);
  if (!parsed.success) return null;
  const s = parsed.data;
  const status = Object.hasOwn(SUBSCRIPTION_STATUS, s.status)
    ? SUBSCRIPTION_STATUS[s.status]
    : undefined;
  const amount = decimalAmountToMinorUnits(s.auto_recurring.transaction_amount);
  if (status === undefined || amount === null) return null;
  // Dia del calendario del proximo cobro: la fecha tal como la informa Mercado Pago (su hora local).
  const nextDay = s.next_payment_date ? /^\d{4}-\d{2}-\d{2}/.exec(s.next_payment_date)?.[0] : null;
  const result = ProviderSubscriptionSchema.safeParse({
    providerSubscriptionId: idOrNull(s.id),
    status,
    amount,
    currency: s.auto_recurring.currency_id,
    externalReference: s.external_reference ?? null,
    nextPaymentDay: nextDay ?? null,
  });
  return result.success ? result.data : null;
}
