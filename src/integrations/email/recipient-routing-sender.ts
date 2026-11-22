import { assertSafeMessage, type EmailMessage, type EmailSender } from "./email-sender.js";

/**
 * Destinatarios permitidos fuera de produccion (D30). Un emisor que envuelve al real: las direcciones de la lista
 * explicita salen por el proveedor real; cualquier otra va al emisor LOCAL (Mailpit o el falso) y no sale a internet.
 * Sirve para probar el envio real sin mandar emails a direcciones inventadas (rebotan y danan la reputacion del
 * dominio remitente). En produccion `EMAIL_ALLOWED_RECIPIENTS` se rechaza (`loadWorkerEnv`): este emisor no se arma.
 *
 * Nunca se pierde un email en silencio: el destino desviado se informa por `onDiverted` SOLO como cantidad. Ni este
 * modulo ni sus avisos llevan direcciones (sin datos personales en logs).
 */
export interface RecipientRoutingOptions {
  /** Emisor del proveedor real (Resend). Solo recibe mensajes cuyos destinatarios estan TODOS en la lista. */
  real: EmailSender;
  /** Emisor local (Mailpit por el servidor de fakes, o el falso en memoria). Recibe todo lo demas. */
  local: EmailSender;
  /** Direcciones permitidas (se comparan sin distinguir mayusculas). Vacia = ningun destino sale a internet. */
  allowed: readonly string[];
  /** Cantidad de destinatarios desviados al emisor local en este envio (nunca las direcciones). */
  onDiverted?: (count: number) => void;
}

export class RecipientRoutingEmailSender implements EmailSender {
  private readonly real: EmailSender;
  private readonly local: EmailSender;
  private readonly allowed: ReadonlySet<string>;
  private readonly onDiverted: ((count: number) => void) | undefined;

  constructor(options: RecipientRoutingOptions) {
    this.real = options.real;
    this.local = options.local;
    this.allowed = new Set(options.allowed.map((address) => address.trim().toLowerCase()));
    this.onDiverted = options.onDiverted;
  }

  async send(message: EmailMessage): Promise<void> {
    // La misma validacion que hacen los emisores reales y falsos: un mensaje invalido no sale por ningun camino.
    assertSafeMessage(message);
    const toReal = message.to.filter((address) => this.allowed.has(address.toLowerCase()));
    const toLocal = message.to.filter((address) => !this.allowed.has(address.toLowerCase()));
    // Primero el proveedor real: su `Idempotency-Key` evita duplicar el envio real si el job se reintenta.
    if (toReal.length > 0) await this.real.send({ ...message, to: toReal });
    if (toLocal.length > 0) {
      await this.local.send({ ...message, to: toLocal });
      this.onDiverted?.(toLocal.length);
    }
  }
}
