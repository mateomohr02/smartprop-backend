import {
  decimalAmountToMinorUnits,
  normalizeMercadoPagoPaymentStatus,
  ProviderIdSchema,
  ProviderPaymentSchema,
  ProviderSubscriptionSchema,
  type ProviderPayment,
  type ProviderSubscription,
  type ProviderSubscriptionStatus,
} from "@smartprop/shared";
import { z } from "zod";
import {
  MercadoPagoRejectedError,
  MercadoPagoUnavailableError,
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

  constructor(options: HttpMercadoPagoOptions) {
    if (options.accessToken.length === 0) throw new Error("Mercado Pago: falta el access token");
    this.accessToken = options.accessToken;
    this.baseUrl = (options.baseUrl ?? MERCADOPAGO_API_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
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
        auto_recurring: {
          frequency: 1,
          frequency_type: "months",
          // Entero en centavos -> decimal de la API (siempre con 2 decimales exactos).
          transaction_amount: input.amount / 100,
          currency_id: input.currency,
          ...(input.startsAt ? { start_date: input.startsAt.toISOString() } : {}),
        },
      },
    });
    const parsed = CreatedSchema.safeParse(body);
    if (!parsed.success) throw new MercadoPagoUnavailableError();
    return { providerSubscriptionId: parsed.data.id, checkoutUrl: parsed.data.init_point };
  }

  async getPayment(id: string, kind: ProviderPaymentKind): Promise<ProviderPayment | null> {
    if (!PROVIDER_ID.safeParse(id).success) return null;
    const path =
      kind === "payment"
        ? `/v1/payments/${encodeURIComponent(id)}`
        : `/authorized_payments/${encodeURIComponent(id)}`;
    const body = await this.request("GET", path);
    if (body === null) return null;
    return kind === "payment" ? toProviderPayment(body) : toAuthorizedPayment(body);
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
      const payment = toProviderPayment(item);
      if (payment) out.push(payment);
    }
    return out;
  }
}

/* ---------------------------------------------------------------------------------------------------------
 * Normalizacion de las respuestas (formas de la documentacion publica de Mercado Pago).
 * ------------------------------------------------------------------------------------------------------- */

const PROVIDER_ID = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

const CreatedSchema = z.object({ id: ProviderIdSchema, init_point: z.url() });
const SearchSchema = z.object({ results: z.array(z.unknown()).max(500) });

const optionalId = z.union([z.string(), z.number()]).nullish();

const RawPaymentSchema = z.object({
  id: z.union([z.string(), z.number()]),
  status: z.string(),
  transaction_amount: z.number(),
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

function toProviderPayment(raw: unknown): ProviderPayment | null {
  const parsed = RawPaymentSchema.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data;
  const status = normalizeMercadoPagoPaymentStatus(p.status);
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
  const status = normalizeMercadoPagoPaymentStatus(p.payment?.status ?? "pending");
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
