import {
  assertSafeMessage,
  EmailSendError,
  type EmailMessage,
  type EmailSender,
} from "./email-sender.js";

export const RESEND_DEFAULT_BASE_URL = "https://api.resend.com";

export interface ResendEmailSenderOptions {
  /** API key de Resend (secreto: nunca se registra ni viaja en un error). */
  apiKey: string;
  /** Por defecto `https://api.resend.com`. En E2E apunta al servidor de fakes (`<fakes>/resend`). */
  baseUrl?: string;
  /** Tope del pedido (ms). Debe ser menor que la reserva del job. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Implementacion real: `POST <base>/emails` con `Authorization: Bearer <apiKey>` y `Idempotency-Key`. Un solo intento
 * por llamada (los reintentos son del outbox) y sin seguir redirecciones (un redirect podria sacar la clave del
 * proveedor). Envia `text` y, si el mensaje lo trae, `html` (armado por el layout comun, que escapa todo).
 */
export class ResendEmailSender implements EmailSender {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ResendEmailSenderOptions) {
    if (!options.apiKey) throw new Error("ResendEmailSender: falta la API key");
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? RESEND_DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async send(message: EmailMessage): Promise<void> {
    assertSafeMessage(message);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/emails`, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          "Idempotency-Key": message.idempotencyKey,
        },
        body: JSON.stringify({
          from: formatFrom(message.from.address, message.from.name),
          to: message.to,
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
          ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        }),
        signal: message.signal ? AbortSignal.any([timeout, message.signal]) : timeout,
      });
    } catch {
      // Timeout, corte de red o redireccion: el motivo puede contener la URL, asi que no se propaga.
      throw new EmailSendError("unavailable");
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status < 300) return;
    if (response.status === 429 || response.status >= 500) {
      throw new EmailSendError("unavailable", response.status);
    }
    throw new EmailSendError("rejected", response.status);
  }
}

/** `"Nombre" <direccion>`; el nombre ya paso `assertSafeMessage` (sin control, comillas ni angulos). */
export function formatFrom(address: string, name?: string): string {
  const clean = name?.trim();
  return clean ? `"${clean.replace(/\\/g, "")}" <${address}>` : address;
}
