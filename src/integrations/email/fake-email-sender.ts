import {
  assertSafeMessage,
  EmailSendError,
  type EmailMessage,
  type EmailSender,
} from "./email-sender.js";

export type SentEmail = Omit<EmailMessage, "signal">;

/**
 * Implementacion falsa en memoria (pruebas unitarias, de integracion y arnes E2E): imita a un proveedor con clave
 * de idempotencia (una clave ya aceptada no se vuelve a enviar) y valida el mensaje como el real. `failNext` y
 * `alwaysFail` simulan un proveedor caido; `alwaysReject`, un rechazo 4xx.
 */
export class FakeEmailSender implements EmailSender {
  /** Un elemento por envio aceptado (sin repetir claves de idempotencia). */
  readonly sent: SentEmail[] = [];
  /** Cantidad de llamadas a `send`, incluidas las repetidas y las que fallaron. */
  attempts = 0;
  /** Si es mayor que 0, la proxima llamada falla (y lo decrementa). */
  failNext = 0;
  /** Si es `true`, TODAS las llamadas fallan. */
  alwaysFail = false;
  /** Si es `true`, TODAS las llamadas se rechazan con un 4xx. */
  alwaysReject = false;
  /** Si devuelve `true` para un mensaje, ese envio se rechaza con un 4xx (p. ej. un remitente cuyo dominio no esta verificado). */
  rejectWhen: ((message: EmailMessage) => boolean) | undefined;
  private readonly keys = new Set<string>();

  send(message: EmailMessage): Promise<void> {
    this.attempts += 1;
    try {
      assertSafeMessage(message);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new EmailSendError("invalid_message"));
    }
    if (this.alwaysReject || this.rejectWhen?.(message) === true)
      return Promise.reject(new EmailSendError("rejected", 403));
    if (this.alwaysFail || this.failNext > 0) {
      if (this.failNext > 0) this.failNext -= 1;
      return Promise.reject(new EmailSendError("unavailable", 503));
    }
    if (this.keys.has(message.idempotencyKey)) return Promise.resolve();
    this.keys.add(message.idempotencyKey);
    this.sent.push({
      from: { ...message.from },
      to: [...message.to],
      ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      subject: message.subject,
      text: message.text,
      ...(message.html ? { html: message.html } : {}),
      idempotencyKey: message.idempotencyKey,
    });
    return Promise.resolve();
  }

  /** Envios a una direccion. */
  to(address: string): SentEmail[] {
    return this.sent.filter((email) => email.to.includes(address));
  }

  reset(): void {
    this.sent.length = 0;
    this.keys.clear();
    this.attempts = 0;
    this.failNext = 0;
    this.alwaysFail = false;
    this.alwaysReject = false;
    this.rejectWhen = undefined;
  }
}
