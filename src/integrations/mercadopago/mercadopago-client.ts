import type { ProviderPayment, ProviderPreference, ProviderSubscription } from "@smartprop/shared";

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
  /**
   * Frecuencia de cobro en meses (`BILLING_CYCLE_MONTHS`: 1, 3, 6 o 12; D43.4). Sin ella, mensual (1), como antes.
   * Viaja como `auto_recurring.frequency` con `frequency_type: months`.
   */
  frequencyMonths?: 1 | 3 | 6 | 12;
  /** `notification_url` de la preaprobacion (D43.8); `null`/ausente = no se manda (desarrollo sin URL publica). */
  notificationUrl?: string | null;
  /** Reintentar el mismo pedido no crea otra suscripcion en Mercado Pago. */
  idempotencyKey: string;
}

export interface CreatedProviderSubscription {
  providerSubscriptionId: string;
  /** Direccion de pago a la que se redirige al usuario. */
  checkoutUrl: string;
}

/** Preferencia de Checkout Pro para un pago unico (D43.1). */
export interface CreateProviderPreferenceInput {
  /** `chg:<chargeId>` (`buildMercadoPagoChargeReference`): nunca el tenant. */
  externalReference: string;
  /** Texto del item que ve el pagador (nombre del plan o de la configuracion). */
  title: string;
  /** Monto en la unidad minima de ARS (entero). Lo fija la API desde `Plan`/`PlanPrice`, nunca el cliente. */
  amount: number;
  currency: "ARS";
  /** Email del pagador si se conoce (opcional). Solo viaja a Mercado Pago. */
  payerEmail?: string | null;
  /** A donde vuelve el pagador (https; `auto_return` solo si `success` es https). */
  backUrls: { success: string; pending: string; failure: string };
  /** `notification_url` de la preferencia (D43.8); `null`/ausente = no se manda. */
  notificationUrl?: string | null;
  /** Desde cuando es valido el link (el reloj inyectado). */
  validFrom: Date;
  /** Vencimiento del link; el del ticket de medios offline (`date_of_expiration`) nunca lo supera. */
  expiresAt: Date;
  /** Descriptor del resumen de la tarjeta (opcional, hasta 22 caracteres). */
  statementDescriptor?: string | null;
  /** Reintentar el mismo pedido no crea otra preferencia (`X-Idempotency-Key`). */
  idempotencyKey: string;
}

export interface SearchProviderPaymentsInput {
  /** `sub:<subscriptionId>` o `chg:<chargeId>`. */
  externalReference: string;
  /** Pagos creados desde este instante. */
  since: Date;
}

export interface MercadoPagoClient {
  createSubscription(input: CreateProviderSubscriptionInput): Promise<CreatedProviderSubscription>;
  /** `POST /checkout/preferences`: devuelve el `init_point` (nunca el `sandbox_init_point`). */
  createPreference(input: CreateProviderPreferenceInput): Promise<ProviderPreference>;
  /** Vence el link de una preferencia en `at` (`PUT /checkout/preferences/{id}`). Una preferencia inexistente no es un error. */
  expirePreference(id: string, at: Date): Promise<void>;
  /** `PUT /preapproval/{id}` con el monto nuevo de cada cobro (unidad minima de ARS, D43.5). Idempotente. */
  updateSubscriptionAmount(id: string, amount: number, currency: "ARS"): Promise<void>;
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
