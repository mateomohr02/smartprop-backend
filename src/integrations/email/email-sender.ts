/**
 * Envio de emails transaccionales (L03, D17) detras de una interfaz: el worker nunca llama al proveedor desde otro
 * lugar. Hay una implementacion real (`ResendEmailSender`, API de Resend) y una falsa en memoria
 * (`FakeEmailSender`). Las pruebas NUNCA llaman a Resend real.
 *
 * Cuerpo multipart: texto plano (siempre) y HTML opcional con el estilo de la inmobiliaria. El HTML lo arma SOLO el layout
 * comun (`html-layout.ts`), que escapa todo texto: nada de lo que escribe el visitante llega como marcado.
 */
export interface EmailAddress {
  /** Direccion (`persona@dominio.tld`). Sin espacios, comillas ni angulos. */
  address: string;
  /** Nombre visible opcional. Sin saltos de linea ni caracteres de control. */
  name?: string;
}

export interface EmailMessage {
  from: EmailAddress;
  /** Una o mas direcciones. El worker envia un mensaje por destinatario (los agentes no ven las direcciones de los otros). */
  to: readonly string[];
  /** Direccion de respuesta (opcional). */
  replyTo?: string;
  subject: string;
  /** Cuerpo en texto plano (siempre presente: es la version alternativa del HTML). */
  text: string;
  /** Cuerpo HTML opcional (del layout comun: tablas y estilos en linea, sin scripts ni recursos remotos salvo el logo). */
  html?: string;
  /** Clave de idempotencia (la del job del outbox): el proveedor no duplica un envio repetido con la misma clave. */
  idempotencyKey: string;
  /** Se cancela cuando vence la reserva del job. */
  signal?: AbortSignal;
}

export interface EmailSender {
  /** Lanza `EmailSendError` si el proveedor no responde o rechaza el mensaje. */
  send(message: EmailMessage): Promise<void>;
}

export type EmailSendErrorCode =
  /** Sin respuesta (timeout, red, redireccion) o 5xx/429: se reintenta. */
  | "unavailable"
  /** El proveedor rechazo el mensaje (4xx): clave, remitente o contenido invalidos. El job se reintenta igual (puede ser una verificacion de dominio en curso). */
  | "rejected"
  /** El mensaje no pasa la validacion local (cabeceras con saltos de linea, direcciones invalidas): nunca sale. */
  | "invalid_message";

/** El mensaje y los campos NUNCA llevan direcciones, el asunto, el cuerpo ni la respuesta del proveedor: solo el codigo y el status. */
export class EmailSendError extends Error {
  readonly code: EmailSendErrorCode;
  readonly status: number | undefined;

  constructor(code: EmailSendErrorCode, status?: number) {
    super(`Envio de email: ${code}${status === undefined ? "" : ` (HTTP ${String(status)})`}`);
    this.name = "EmailSendError";
    this.code = code;
    this.status = status;
  }
}

/** Tope del cuerpo HTML (Gmail recorta cerca de 102 KB). */
const MAX_HTML = 100_000;
const ADDRESS = /^[^@\s<>",;()\\]+@[^@\s<>",;()\\]+\.[^@\s<>",;()\\]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export function isSafeAddress(value: string): boolean {
  return value.length <= 254 && ADDRESS.test(value);
}

/**
 * Validacion local previa a cualquier envio (real o falso): una cabecera con saltos de linea permitiria inyectar
 * cabeceras (`Bcc:`); una direccion con angulos o comillas, falsificar el remitente.
 */
export function assertSafeMessage(message: EmailMessage): void {
  const addresses = [
    message.from.address,
    ...message.to,
    ...(message.replyTo ? [message.replyTo] : []),
  ];
  if (message.to.length === 0 || message.to.length > 50) {
    throw new EmailSendError("invalid_message");
  }
  if (!addresses.every(isSafeAddress)) throw new EmailSendError("invalid_message");
  const name = message.from.name;
  if (name !== undefined && (CONTROL.test(name) || /[<>"]/.test(name) || name.length > 120)) {
    throw new EmailSendError("invalid_message");
  }
  if (
    CONTROL.test(message.subject) ||
    message.subject.length === 0 ||
    message.subject.length > 200
  ) {
    throw new EmailSendError("invalid_message");
  }
  if (message.text.length === 0 || message.text.length > 20_000) {
    throw new EmailSendError("invalid_message");
  }
  if (message.html !== undefined && (message.html.length === 0 || message.html.length > MAX_HTML)) {
    throw new EmailSendError("invalid_message");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,159}$/.test(message.idempotencyKey)) {
    throw new EmailSendError("invalid_message");
  }
}
