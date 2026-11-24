import type {
  PaymentStatus,
  ProviderPayment,
  ProviderPreference,
  ProviderSubscription,
} from "@smartprop/shared";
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

export type FakeMercadoPagoCall =
  | { method: "createSubscription"; input: CreateProviderSubscriptionInput }
  | { method: "createPreference"; input: CreateProviderPreferenceInput }
  | { method: "expirePreference"; id: string; at: Date }
  | { method: "updateSubscriptionAmount"; id: string; amount: number }
  | { method: "getPayment"; id: string; kind: ProviderPaymentKind }
  | { method: "getSubscription"; id: string }
  | { method: "cancelSubscription"; id: string }
  | { method: "searchPayments"; input: SearchProviderPaymentsInput };

/**
 * Mercado Pago FALSO en memoria (pruebas unitarias, de integracion, de aislamiento y arnes E2E; desarrollo sin
 * credenciales). Nada sale a internet. Las pruebas siembran lo que "el proveedor responde" (`setPayment`,
 * `setSubscription`) y despues verifican que el codigo CONSULTO al proveedor (`calls`): el webhook nunca es la fuente
 * del estado. `unavailable` simula una caida transitoria.
 */
export class FakeMercadoPagoClient implements MercadoPagoClient {
  readonly calls: FakeMercadoPagoCall[] = [];
  /** Suscripciones creadas por `createSubscription`, en orden. */
  readonly created: CreateProviderSubscriptionInput[] = [];
  /** Si es `true`, TODA llamada falla como una caida transitoria. */
  unavailable = false;
  /** Si es `true`, `cancelSubscription` falla (el resto sigue funcionando). */
  cancelFails = false;
  /** Si es `true`, `expirePreference` falla (el resto sigue funcionando). */
  expireFails = false;
  /** Si es `true`, `updateSubscriptionAmount` falla de forma transitoria (el resto sigue funcionando). */
  updateAmountFails = false;
  /** Si es `true`, `updateSubscriptionAmount` es RECHAZADO de forma definitiva (4xx): reintentar no ayuda. */
  updateAmountRejects = false;
  /**
   * Gancho que `createSubscription` espera antes de crear (pruebas de concurrencia: una barrera que suelta a dos pedidos a la
   * vez). Sin gancho no espera nada.
   */
  beforeCreateSubscription: (() => Promise<void>) | null = null;
  /** Gancho que `updateSubscriptionAmount` espera antes de responder (un PUT "en vuelo" en las pruebas de concurrencia). */
  beforeUpdateSubscriptionAmount: (() => Promise<void>) | null = null;
  /** Si es un numero, `createPreference` rechaza el pedido si el monto es MENOR (el minimo de Mercado Pago). */
  preferenceMinimumAmount: number | null = null;
  /** Preferencias creadas, por id (`expired` = ya vencidas con `expirePreference`). */
  readonly preferences = new Map<
    string,
    { input: CreateProviderPreferenceInput; expired: boolean }
  >();
  /** Montos enviados a `updateSubscriptionAmount`, en orden. */
  readonly amountUpdates: Array<{ id: string; amount: number }> = [];
  private paymentCounter = 0;
  private preferenceCounter = 0;
  /** Pago devuelto por `getPayment`, por tipo e id. */
  private readonly payments = new Map<string, ProviderPayment>();
  private readonly subscriptions = new Map<string, ProviderSubscription>();
  private counter = 0;

  private key(kind: ProviderPaymentKind, id: string): string {
    return `${kind}:${id}`;
  }

  /** Siembra un pago del proveedor (lo que `GET /v1/payments/{id}` devolveria). */
  setPayment(payment: ProviderPayment, kind: ProviderPaymentKind = "payment"): void {
    this.payments.set(this.key(kind, payment.providerPaymentId), payment);
  }

  /** Siembra el id con que el webhook llama a un cobro recurrente (distinto del id del pago real). */
  setPaymentAs(kind: ProviderPaymentKind, dataId: string, payment: ProviderPayment): void {
    this.payments.set(this.key(kind, dataId), payment);
  }

  /**
   * Simula que alguien paga una preferencia (por su `external_reference`, `chg:<id>`): crea el pago en el proveedor con el estado
   * dado (por defecto `pending`: un ticket de Rapipago o un pago en proceso) y lo deja listo para que `getPayment` y
   * `searchPayments` lo devuelvan. `amount` por defecto es el de la preferencia. Devuelve el pago.
   */
  payPreference(
    externalReference: string,
    options: {
      status?: PaymentStatus;
      amount?: number;
      currency?: "ARS";
      providerPaymentId?: string;
      createdAt?: Date;
    } = {},
  ): ProviderPayment {
    const preference = [...this.preferences.values()].find(
      (p) => p.input.externalReference === externalReference,
    );
    this.paymentCounter += 1;
    const status = options.status ?? "pending";
    const createdAt = (options.createdAt ?? new Date()).toISOString();
    const payment: ProviderPayment = {
      providerPaymentId: options.providerPaymentId ?? `fake-payment-${String(this.paymentCounter)}`,
      status,
      amount: options.amount ?? preference?.input.amount ?? 0,
      currency: options.currency ?? "ARS",
      externalReference,
      providerSubscriptionId: null,
      createdAt,
      approvedAt: status === "approved" ? createdAt : null,
    };
    this.setPayment(payment);
    return payment;
  }

  /**
   * Cambia el estado de un pago del proveedor (aprobacion demorada: un pago `pending` que se aprueba despues). `approvedAt`
   * al aprobar; lo ve la siguiente consulta, no una anterior. Lanza si el pago no existe (error de la prueba).
   */
  setPaymentStatus(providerPaymentId: string, status: PaymentStatus, at: Date = new Date()): void {
    let found = false;
    for (const [key, payment] of this.payments) {
      if (payment.providerPaymentId !== providerPaymentId) continue;
      found = true;
      this.payments.set(key, {
        ...payment,
        status,
        approvedAt: status === "approved" ? at.toISOString() : payment.approvedAt,
      });
    }
    if (!found) throw new Error("Pago desconocido en el proveedor falso");
  }

  /** Atajo: aprueba un pago pendiente (`setPaymentStatus(..., "approved")`). */
  approveLater(providerPaymentId: string, at: Date = new Date()): void {
    this.setPaymentStatus(providerPaymentId, "approved", at);
  }

  setSubscription(subscription: ProviderSubscription): void {
    this.subscriptions.set(subscription.providerSubscriptionId, subscription);
  }

  subscription(id: string): ProviderSubscription | undefined {
    return this.subscriptions.get(id);
  }

  callsTo(method: FakeMercadoPagoCall["method"]): FakeMercadoPagoCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  reset(): void {
    this.calls.length = 0;
    this.created.length = 0;
    this.preferences.clear();
    this.amountUpdates.length = 0;
    this.expireFails = false;
    this.updateAmountFails = false;
    this.updateAmountRejects = false;
    this.beforeCreateSubscription = null;
    this.beforeUpdateSubscriptionAmount = null;
    this.preferenceMinimumAmount = null;
    this.paymentCounter = 0;
    this.preferenceCounter = 0;
    this.payments.clear();
    this.subscriptions.clear();
    this.unavailable = false;
    this.cancelFails = false;
    this.counter = 0;
  }

  private guard(): void {
    if (this.unavailable) throw new MercadoPagoUnavailableError();
  }

  async createSubscription(
    input: CreateProviderSubscriptionInput,
  ): Promise<CreatedProviderSubscription> {
    this.calls.push({ method: "createSubscription", input });
    this.guard();
    if (this.beforeCreateSubscription) await this.beforeCreateSubscription();
    this.counter += 1;
    const providerSubscriptionId = `fake-preapproval-${String(this.counter)}`;
    this.created.push(input);
    this.subscriptions.set(providerSubscriptionId, {
      providerSubscriptionId,
      status: "pending",
      amount: input.amount,
      currency: input.currency,
      externalReference: input.externalReference,
      nextPaymentDay: null,
    });
    return {
      providerSubscriptionId,
      checkoutUrl: `https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=${providerSubscriptionId}`,
    };
  }

  createPreference(input: CreateProviderPreferenceInput): Promise<ProviderPreference> {
    this.calls.push({ method: "createPreference", input });
    try {
      this.guard();
      if (this.preferenceMinimumAmount !== null && input.amount < this.preferenceMinimumAmount) {
        throw new MercadoPagoRejectedError(400);
      }
    } catch (error) {
      return Promise.reject(error as Error);
    }
    // La misma clave de idempotencia devuelve la misma preferencia (como el proveedor real).
    for (const [id, existing] of this.preferences) {
      if (existing.input.idempotencyKey === input.idempotencyKey) {
        return Promise.resolve({
          providerPreferenceId: id,
          checkoutUrl: `https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=${id}`,
        });
      }
    }
    this.preferenceCounter += 1;
    const providerPreferenceId = `fake-pref-${String(this.preferenceCounter)}`;
    this.preferences.set(providerPreferenceId, { input, expired: false });
    return Promise.resolve({
      providerPreferenceId,
      checkoutUrl: `https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=${providerPreferenceId}`,
    });
  }

  expirePreference(id: string, at: Date): Promise<void> {
    this.calls.push({ method: "expirePreference", id, at });
    try {
      this.guard();
      if (this.expireFails) throw new MercadoPagoUnavailableError();
    } catch (error) {
      return Promise.reject(error as Error);
    }
    const current = this.preferences.get(id);
    if (current) this.preferences.set(id, { ...current, expired: true });
    return Promise.resolve();
  }

  async updateSubscriptionAmount(id: string, amount: number, _currency?: "ARS"): Promise<void> {
    this.calls.push({ method: "updateSubscriptionAmount", id, amount });
    if (this.beforeUpdateSubscriptionAmount) await this.beforeUpdateSubscriptionAmount();
    this.guard();
    if (this.updateAmountFails) throw new MercadoPagoUnavailableError();
    if (this.updateAmountRejects) throw new MercadoPagoRejectedError(400);
    this.amountUpdates.push({ id, amount });
    const current = this.subscriptions.get(id);
    if (current) this.subscriptions.set(id, { ...current, amount });
  }

  getPayment(id: string, kind: ProviderPaymentKind): Promise<ProviderPayment | null> {
    this.calls.push({ method: "getPayment", id, kind });
    try {
      this.guard();
    } catch (error) {
      return Promise.reject(error as Error);
    }
    return Promise.resolve(this.payments.get(this.key(kind, id)) ?? null);
  }

  getSubscription(id: string): Promise<ProviderSubscription | null> {
    this.calls.push({ method: "getSubscription", id });
    try {
      this.guard();
    } catch (error) {
      return Promise.reject(error as Error);
    }
    return Promise.resolve(this.subscriptions.get(id) ?? null);
  }

  cancelSubscription(id: string): Promise<void> {
    this.calls.push({ method: "cancelSubscription", id });
    try {
      this.guard();
      if (this.cancelFails) throw new MercadoPagoUnavailableError();
    } catch (error) {
      return Promise.reject(error as Error);
    }
    const current = this.subscriptions.get(id);
    if (current) this.subscriptions.set(id, { ...current, status: "cancelled" });
    return Promise.resolve();
  }

  searchPayments(input: SearchProviderPaymentsInput): Promise<ProviderPayment[]> {
    this.calls.push({ method: "searchPayments", input });
    try {
      this.guard();
    } catch (error) {
      return Promise.reject(error as Error);
    }
    const seen = new Set<string>();
    const found: ProviderPayment[] = [];
    for (const payment of this.payments.values()) {
      if (seen.has(payment.providerPaymentId)) continue;
      if (
        payment.externalReference === input.externalReference &&
        new Date(payment.createdAt).getTime() >= input.since.getTime()
      ) {
        seen.add(payment.providerPaymentId);
        found.push(payment);
      }
    }
    return Promise.resolve(
      found.sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) ||
          a.providerPaymentId.localeCompare(b.providerPaymentId),
      ),
    );
  }
}
