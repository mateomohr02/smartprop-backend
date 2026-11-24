import { assertSafeMessage, type EmailMessage, type EmailSender } from "./email-sender.js";

/**
 * Modo de entrega `allowlist` (staging). Envuelve al emisor real: solo las direcciones de la lista salen por el
 * proveedor; cualquier otra se DESCARTA (no va a ningun emisor local, a diferencia de D30). Un mensaje con destinatarios
 * mezclados se parte: salen los permitidos y el resto se descarta.
 *
 * Descartar no es un error: el job termina `done` y no se reintenta. Lo descartado se informa por `onDropped` SOLO como
 * cantidad; ni este modulo ni sus avisos llevan direcciones (sin datos personales en logs).
 */
export interface AllowlistEmailSenderOptions {
  /** Emisor del proveedor real (Resend). Solo recibe mensajes cuyos destinatarios estan TODOS en la lista. */
  real: EmailSender;
  /** Direcciones permitidas (sin distinguir mayusculas). Vacia = no sale nada. */
  allowed: readonly string[];
  /** Cantidad de destinatarios descartados en este envio (nunca las direcciones). */
  onDropped?: (count: number) => void;
}

export class AllowlistEmailSender implements EmailSender {
  private readonly real: EmailSender;
  private readonly allowed: ReadonlySet<string>;
  private readonly onDropped: ((count: number) => void) | undefined;

  constructor(options: AllowlistEmailSenderOptions) {
    this.real = options.real;
    this.allowed = new Set(options.allowed.map((address) => address.trim().toLowerCase()));
    this.onDropped = options.onDropped;
  }

  async send(message: EmailMessage): Promise<void> {
    // La misma validacion que los demas emisores: un mensaje invalido falla igual aunque se fuera a descartar.
    assertSafeMessage(message);
    const permitted = message.to.filter((address) => this.allowed.has(address.toLowerCase()));
    const dropped = message.to.length - permitted.length;
    if (permitted.length > 0) await this.real.send({ ...message, to: permitted });
    if (dropped > 0) this.onDropped?.(dropped);
  }
}
