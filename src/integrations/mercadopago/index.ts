import { FakeMercadoPagoClient } from "./fake-mercadopago-client.js";
import { HttpMercadoPagoClient } from "./http-mercadopago-client.js";
import type { MercadoPagoClient } from "./mercadopago-client.js";

export { FakeMercadoPagoClient, type FakeMercadoPagoCall } from "./fake-mercadopago-client.js";
export {
  HttpMercadoPagoClient,
  MERCADOPAGO_API_URL,
  type HttpMercadoPagoOptions,
} from "./http-mercadopago-client.js";
export {
  MercadoPagoRejectedError,
  MercadoPagoUnavailableError,
  type CreateProviderPreferenceInput,
  type CreateProviderSubscriptionInput,
  type CreatedProviderSubscription,
  type MercadoPagoClient,
  type ProviderPaymentKind,
  type SearchProviderPaymentsInput,
} from "./mercadopago-client.js";
export {
  computeMercadoPagoSignature,
  isFreshSignatureTimestamp,
  signMercadoPagoWebhook,
  verifyMercadoPagoSignature,
  type VerifyMercadoPagoSignatureInput,
} from "./signature.js";

/** Credenciales de Mercado Pago (variables de entorno; nunca en el repo). */
export interface MercadoPagoSettings {
  accessToken: string;
  /** Secretos del webhook: el vigente y, durante una rotacion, el anterior. */
  webhookSecrets: string[];
  /** Solo para apuntar al servidor de fakes en E2E. */
  apiBaseUrl?: string;
}

/**
 * Real con credenciales; falso en memoria sin ellas (solo el arnes de pruebas y el desarrollo local: `requireSecurityEnv`
 * lo restringe, igual que Cloudinary y Turnstile).
 */
export function createMercadoPagoClient(
  settings: Pick<MercadoPagoSettings, "accessToken" | "apiBaseUrl"> | undefined,
): MercadoPagoClient {
  return settings
    ? new HttpMercadoPagoClient({
        accessToken: settings.accessToken,
        ...(settings.apiBaseUrl ? { baseUrl: settings.apiBaseUrl } : {}),
      })
    : new FakeMercadoPagoClient();
}
