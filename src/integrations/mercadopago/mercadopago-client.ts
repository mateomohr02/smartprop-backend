import type { ProviderPayment, ProviderSubscription } from "@smartprop/shared";

/**
 * Cobro con Mercado Pago (F06, D7, D24) detras de una interfaz: la API nunca llama a Mercado Pago desde otro lugar.
 * Hay una implementacion real (`HttpMercadoPagoClient`, solo con credenciales) y una falsa en memoria
 * (`FakeMercadoPagoClient`, pruebas y desarrollo). Las pruebas NUNCA llaman a Mercado Pago.
 *
 * Contrato comun:
 *  - todo lo que devuelve esta ya NORMALIZADO por `@smartprop/shared` (montos enteros en la unidad minima, solo ARS,
 *    estados propios): quien llama no ve el JSON crudo de Mercado Pago ni datos del pagador ni de la tarjeta;
 *  - `get*` devuelve `null` si el recurso no existe o no se puede usar (otra moneda, forma inesperada): no se aplica
 *    nada y lo ve la conciliacion;
 *  - una falla TRANSITORIA (red, timeout, 5xx, 429) lanza `MercadoPagoUnavailableError`: el webhook responde 503 y
 *    Mercado Pago reintenta; un rechazo definitivo (4xx) lanza `MercadoPagoRejectedError`;
 *  - ni el token, ni el cuerpo de la respuesta, ni el email del pagador salen en un error o en un log.
 */

/** Pago "suelto" (`payment`) o cobro recurrente de una suscripcion (`subscription_authorized_payment`). */
export type ProviderPaymentKind = "payment" | "authorized_payment";

export interface CreateProviderSubscriptionInput {
  /** `sub:<subscriptionId>` (`buildMercadoPagoExternalReference`): nunca el tenant. */
  externalReference: string;
  /** Texto que ve el pagador en Mercado Pago (nombre del plan). */
  reason: string;
  /** Monto de cada cobro en la unidad minima (centavos de ARS). Lo fija la API desde `Plan`, nunca el cliente. */
  amount: number;
  currency: "ARS";
  /** Email del usuario que contrata (Mercado Pago lo exige). Solo viaja a Mercado Pago. */
  payerEmail: string;
  /** A donde vuelve el pagador tras autorizar (https). */
  backUrl: string;
  /** Primer cobro en esta fecha (downgrade: fin del periodo pagado); `null` = ahora. */
  startsAt: Date | null;
  /** Reintentar el mismo pedido no crea otra suscripcion en Mercado Pago. */
  idempotencyKey: string;
}

export interface CreatedProviderSubscription {
  providerSubscriptionId: string;
  /** Direccion de pago a la que se redirige al usuario. */
  checkoutUrl: string;
}

export interface SearchProviderPaymentsInput {
  /** `sub:<subscriptionId>`. */
  externalReference: string;
  /** Pagos creados desde este instante. */
  since: Date;
}

export interface MercadoPagoClient {
  createSubscription(input: CreateProviderSubscriptionInput): Promise<CreatedProviderSubscription>;
  getPayment(id: string, kind: ProviderPaymentKind): Promise<ProviderPayment | null>;
  getSubscription(id: string): Promise<ProviderSubscription | null>;
  cancelSubscription(id: string): Promise<void>;
  searchPayments(input: SearchProviderPaymentsInput): Promise<ProviderPayment[]>;
}

/** Falla transitoria o respuesta inutilizable de Mercado Pago: se reintenta. */
export class MercadoPagoUnavailableError extends Error {
  constructor(message = "Mercado Pago no disponible") {
    super(message);
    this.name = "MercadoPagoUnavailableError";
  }
}

/** Rechazo definitivo (4xx distinto de 404): reintentar no ayuda. Sin el cuerpo de la respuesta. */
export class MercadoPagoRejectedError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Mercado Pago rechazo el pedido (HTTP ${String(status)})`);
    this.name = "MercadoPagoRejectedError";
    this.status = status;
  }
}
