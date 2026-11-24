import {
  classifyMercadoPagoWebhook,
  mercadoPagoWebhookKey,
  type PaymentEventType,
} from "@smartprop/shared";
import type {
  MercadoPagoClient,
  ProviderPaymentKind,
} from "../../integrations/mercadopago/index.js";
import { MercadoPagoUnavailableError } from "../../integrations/mercadopago/index.js";
import { SystemClock, type Clock } from "../../shared/clock/index.js";
import { CodedError } from "../../shared/http/errors.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import {
  BILLING_SCOPES,
  WEBHOOK_PAYMENT_NOT_FOUND_RETRY_MINUTES,
  type BillingConfig,
} from "./billing.config.js";
import type { PendingService } from "./billing.pending.service.js";
import type { ApplyOutcome, PaymentsService } from "./billing.payments.service.js";

/**
 * Webhook de Mercado Pago (SEC-03, F06). La FIRMA ya se verifico antes (`createWebhookVerifier`, superficie `webhook`
 * del registro de rutas). Esto es lo que sigue:
 *  1. Clasificar el cuerpo con `classifyMercadoPagoWebhook`: `invalid` -> 400, tipo que no usamos -> 200 sin hacer nada.
 *  2. El `data.id` del cuerpo debe ser el de la URL (el que firmo Mercado Pago): si no, 400.
 *  3. Repeticion exacta (`mercadoPagoWebhookKey`): tras `webhookReplayPerHour` veces en una hora, el resto se descarta
 *     sin consultar a Mercado Pago (frena una repeticion masiva de una notificacion firmada). Las que pasan igual son
 *     idempotentes por la clave de aplicacion del pago.
 *  4. CONSULTAR el pago (o la suscripcion) a la API de Mercado Pago: el cuerpo del webhook NUNCA es la fuente del estado.
 *  5. Aplicar el pago consultado (`applyProviderPayment`).
 * Responde siempre lo mismo ante un pago desconocido, ya aplicado o con inconsistencia (200): Mercado Pago no debe
 * reintentar eso. Una falla transitoria de Mercado Pago responde 503 (se reintenta); tambien un pago que Mercado Pago aun no
 * devuelve (404) si la notificacion firmada es reciente (`WEBHOOK_PAYMENT_NOT_FOUND_RETRY_MINUTES`: la notificacion puede llegar
 * antes de que el pago se pueda consultar). Pasado ese margen, un 404 es 200 `unmatched`.
 */

export type WebhookOutcome = "ignored" | "replay" | ApplyOutcome;

export interface WebhookServiceDeps {
  payments: Pick<PaymentsService, "applyProviderPayment">;
  /** D43.7: estado de las preaprobaciones (cancelada por Mercado Pago, cambio pendiente). Sin el, solo se consulta. */
  pending?: Pick<PendingService, "handlePreapproval"> | undefined;
  provider: MercadoPagoClient;
  /** Reloj para la ventana del 404 (por defecto, el del sistema). */
  clock?: Clock | undefined;
  limiter?: RateLimiter | undefined;
  config: Pick<BillingConfig, "webhookReplayPerHour">;
  logger?: RunnerLogger | undefined;
}

const KIND_BY_TYPE: Readonly<Partial<Record<PaymentEventType, ProviderPaymentKind>>> = {
  payment: "payment",
  subscription_authorized_payment: "authorized_payment",
};

const HOUR_MS = 3_600_000;

export function createWebhookService(deps: WebhookServiceDeps) {
  const { payments, pending, provider, limiter, config, logger } = deps;
  const clock = deps.clock ?? new SystemClock();
  return {
    /**
     * `dataId` es el `data.id` de la URL que la firma cubre. Devuelve el resultado para la respuesta; lanza
     * `CodedError` 400 ante un cuerpo invalido y propaga `MercadoPagoUnavailableError` (503 en la ruta). `signedAt` es el `ts`
     * firmado de la notificacion (ya verificado como reciente por el verificador); sin el se asume que acaba de llegar.
     */
    async handle(
      body: unknown,
      dataId: string | null,
      signedAt: Date | null = null,
    ): Promise<{ outcome: WebhookOutcome }> {
      const classified = classifyMercadoPagoWebhook(body);
      if (classified.kind === "invalid") {
        throw new CodedError("Notificacion invalida", 400, "VALIDATION_ERROR");
      }
      if (classified.kind === "ignored") return { outcome: "ignored" };
      if (dataId === null || dataId.toLowerCase() !== classified.dataId.toLowerCase()) {
        throw new CodedError("Notificacion invalida", 400, "VALIDATION_ERROR");
      }

      if (limiter) {
        const verdict = await limiter.consume({
          scope: BILLING_SCOPES.webhookReplay,
          value: mercadoPagoWebhookKey(classified),
          limit: config.webhookReplayPerHour,
          windowMs: HOUR_MS,
        });
        if (!verdict.allowed) {
          logger?.info({}, "billing webhook: repeticion descartada");
          return { outcome: "replay" };
        }
      }

      if (classified.type === "subscription_preapproval") {
        // Cambio de estado de la suscripcion en Mercado Pago (autorizada, pausada, cancelada): se CONSULTA (el cuerpo no es la
        // fuente). Una baja descarta el cambio pendiente o marca la suscripcion vigente (D43.7); NUNCA cambia `Tenant.status`:
        // un cobro que no llega lo resuelve el ciclo por tiempo (D24).
        const remote = await provider.getSubscription(classified.dataId);
        if (remote !== null) await pending?.handlePreapproval(remote);
        return { outcome: "ignored" };
      }

      const kind = KIND_BY_TYPE[classified.type];
      if (kind === undefined) return { outcome: "ignored" };
      const payment = await provider.getPayment(classified.dataId, kind);
      if (payment === null) {
        const ageMs = signedAt === null ? 0 : clock.now().getTime() - signedAt.getTime();
        if (ageMs < WEBHOOK_PAYMENT_NOT_FOUND_RETRY_MINUTES * 60_000) {
          // Consistencia eventual: Mercado Pago puede notificar antes de poder devolver el pago. Que reintente.
          throw new MercadoPagoUnavailableError("pago aun no disponible");
        }
        return { outcome: "unmatched" };
      }
      const result = await payments.applyProviderPayment(payment);
      return { outcome: result.outcome };
    },
  };
}

export type WebhookService = ReturnType<typeof createWebhookService>;
