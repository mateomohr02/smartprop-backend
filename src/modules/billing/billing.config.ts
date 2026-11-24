/**
 * Ajustes del modulo `billing` (M8-03). Los limites de uso son constantes (no hay una decision de diseño que los fije):
 * conservadores, para acotar el abuso sin molestar a un uso legitimo.
 */
export interface BillingConfig {
  /** Direccion (https) a la que vuelve el pagador tras autorizar el pago en Mercado Pago. */
  backUrl: string;
  /**
   * `notification_url` de las preferencias y preaprobaciones (D43.8). `null` = no se manda (desarrollo sin URL publica; el cron
   * de pendientes consulta los cobros). En produccion el arranque exige que este configurada.
   */
  notificationUrl: string | null;
  /** Dias que un cobro vencido con un pago `pending` en Mercado Pago (ticket offline) sigue esperando antes de vencer del todo. */
  pendingPaymentGraceDays: number;
  /** Alta o cambio de plan por hora: por inmobiliaria y por usuario de la SESION. */
  checkoutPerTenantPerHour: number;
  checkoutPerUserPerHour: number;
  /** Lecturas del panel de facturacion por minuto, por inmobiliaria. */
  readPerTenantPerMinute: number;
  /** Webhook: pedidos por minuto por IP (antes de verificar la firma; Mercado Pago llama desde pocas IPs). */
  webhookIpPerMinute: number;
  /** Notificaciones IDENTICAS (mismo tipo, accion e id) que se procesan por hora: el resto se descarta sin consultar a Mercado Pago. */
  webhookReplayPerHour: number;
  /** Conciliacion: cuantos dias hacia atras se comparan los pagos del proveedor con la base. */
  reconcileLookbackDays: number;
}

export const DEFAULT_BILLING_CONFIG: BillingConfig = {
  backUrl: "https://smartbusiness.ar/smartprop/panel/billing",
  notificationUrl: null,
  pendingPaymentGraceDays: 14,
  checkoutPerTenantPerHour: 10,
  checkoutPerUserPerHour: 5,
  readPerTenantPerMinute: 120,
  webhookIpPerMinute: 600,
  webhookReplayPerHour: 20,
  reconcileLookbackDays: 40,
};

export function resolveBillingConfig(overrides: Partial<BillingConfig> | undefined): BillingConfig {
  return { ...DEFAULT_BILLING_CONFIG, ...overrides };
}

/** Scopes de los contadores del rate limit (separados por namespace). */
export const BILLING_SCOPES = {
  webhookIp: "billing:webhook:ip",
  webhookReplay: "billing:webhook:replay",
  checkoutTenant: "billing:checkout:tenant",
  checkoutUser: "billing:checkout:user",
  readTenant: "billing:read:tenant",
  readUser: "billing:read:user",
} as const;

/**
 * Las tres direcciones de retorno de un link de pago (D43.1): la base de `BILLING_BACK_URL` con `?resultado=...`.
 * `exito` (aprobado), `pendiente` (en acreditacion) y `fallido`. Ni ids ni datos del pagador viajan en la URL.
 */
export function buildChargeBackUrls(backUrl: string): {
  success: string;
  pending: string;
  failure: string;
} {
  const build = (result: string): string => {
    const url = new URL(backUrl);
    url.searchParams.set("resultado", result);
    return url.toString();
  };
  return { success: build("exito"), pending: build("pendiente"), failure: build("fallido") };
}

/**
 * Horas que la marca `Subscription.providerAmountTarget` puede seguir puesta antes de alertar al equipo
 * (`BillingProviderAmountSyncStale`): pasado ese tiempo el monto de la preaprobacion en Mercado Pago no se logro actualizar y se
 * esta cobrando el monto viejo (el pago se acepta mientras la marca siga activa, pero hay que corregirlo a mano).
 */
export const AMOUNT_SYNC_STALE_HOURS = 24;

/**
 * Dias que, con la marca `providerAmountTarget` activa, siguen valiendo los montos que Mercado Pago todavia puede estar cobrando
 * (el previo y los empujados): pasado ese tope un pago por uno de ellos se retiene como `amount_mismatch` y alerta. Cuenta desde
 * `Subscription.providerAmountTargetSince`. Cubre un ciclo mensual completo mas margen: despues de eso hay que corregirlo a mano.
 */
export const PROVIDER_AMOUNT_PREVIOUS_MAX_DAYS = 14;

/**
 * Minutos desde el `ts` firmado del webhook durante los que un pago que Mercado Pago aun no devuelve (404) se responde 503 para que
 * reintente (consistencia eventual: la notificacion puede llegar antes de que el pago se pueda consultar). Debe ser MENOR que la
 * tolerancia de la firma (`WEBHOOK_TS_TOLERANCE_SECONDS`, 5 min): una notificacion mas vieja ya se rechaza antes con 401, y asi el
 * 200 `unmatched` posterior sigue siendo alcanzable.
 */
export const WEBHOOK_PAYMENT_NOT_FOUND_RETRY_MINUTES = 3;
