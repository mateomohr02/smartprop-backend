import type { ProviderPayment, ProviderSubscription } from "@smartprop/shared";
import {
  MercadoPagoUnavailableError,
  type CreateProviderSubscriptionInput,
  type CreatedProviderSubscription,
  type MercadoPagoClient,
  type ProviderPaymentKind,
  type SearchProviderPaymentsInput,
} from "./mercadopago-client.js";

export type FakeMercadoPagoCall =
  | { method: "createSubscription"; input: CreateProviderSubscriptionInput }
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
    this.payments.clear();
    this.subscriptions.clear();
    this.unavailable = false;
    this.cancelFails = false;
    this.counter = 0;
  }

  private guard(): void {
    if (this.unavailable) throw new MercadoPagoUnavailableError();
  }

  createSubscription(input: CreateProviderSubscriptionInput): Promise<CreatedProviderSubscription> {
    this.calls.push({ method: "createSubscription", input });
    try {
      this.guard();
    } catch (error) {
      return Promise.reject(error as Error);
    }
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
    return Promise.resolve({
      providerSubscriptionId,
      checkoutUrl: `https://www.mercadopago.test/subscriptions/checkout?preapproval_id=${providerSubscriptionId}`,
    });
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
