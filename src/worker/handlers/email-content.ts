import type { ListingLocale } from "@smartprop/shared";
import { isSafeAddress } from "../../integrations/email/index.js";

/**
 * Contenido de los emails (M5-03). SEGURIDAD DE CONTENIDO (SEC-06; criterios de aceptacion de M5-02):
 * - Plantillas de SOLO TEXTO PLANO: no hay cuerpo HTML, asi que nada de lo que escribe el visitante llega como
 *   marcado.
 * - `neutralizeVisitorText` limpia nombre y mensaje: sin caracteres de control ni de direccion de lectura, sin
 *   angulos (`<`, `>` pasan a `‹`, `›`) y SIN ENLACES (URL, `www.`, dominios, `mailto:`/`javascript:`...): cada uno se
 *   reemplaza por `[enlace omitido]`, para que ningun cliente de correo los convierta en un enlace clickeable.
 * - El asunto y el remitente NUNCA llevan texto del visitante (evita inyeccion de cabeceras y suplantacion).
 * - La confirmacion al visitante no repite su mensaje.
 */

export const LINK_PLACEHOLDER = "[enlace omitido]";
const MAX_NAME = 120;
const MAX_MESSAGE = 2_000;
const MAX_TITLE = 120;

// Esquemas (`http://`, `javascript:`, `data:`...), `www.` y dominios con TLD de letras, con su ruta o consulta.
const URL_LIKE = new RegExp(
  [
    String.raw`\b(?:[a-z][a-z0-9+.-]{1,15}:\/\/|(?:mailto|tel|sms|javascript|vbscript|data|file|blob|whatsapp|callto):)\S*`,
    String.raw`\bwww\.\S*`,
    String.raw`\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/:?#]\S*)?`,
  ].join("|"),
  "giu",
);
// Controles (salvo \n y \t, tratados aparte), formato invisible y marcas de direccion de lectura (bidi).
/* eslint-disable no-control-regex */
const CONTROL =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\ufeff]/gu;
/* eslint-enable no-control-regex */

export interface NeutralizeOptions {
  /** Conserva los saltos de linea (el mensaje); si no, todo queda en una sola linea (el nombre). */
  multiline?: boolean;
  max: number;
}

/** Texto del visitante (o del tenant) listo para un email de texto plano: ver la cabecera de este archivo. */
export function neutralizeVisitorText(input: string, options: NeutralizeOptions): string {
  let text = input.normalize("NFKC").replace(/\r\n?/g, "\n").replace(/\t/g, " ");
  text = text.replace(CONTROL, "");
  // El reemplazo de enlaces va ANTES de tocar los angulos: `<https://x>` no se disfraza de otra cosa.
  text = text.replace(URL_LIKE, LINK_PLACEHOLDER);
  text = text.replace(/</g, "‹").replace(/>/g, "›");
  if (options.multiline) {
    text = text
      .split("\n")
      .map((line) => line.replace(/[ ]{2,}/g, " ").trimEnd())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  } else {
    text = text
      .replace(/\n+/g, " ")
      .replace(/[ ]{2,}/g, " ")
      .trim();
  }
  if (text.length > options.max) text = `${text.slice(0, options.max - 1).trimEnd()}…`;
  return text;
}

export const cleanName = (value: string): string => neutralizeVisitorText(value, { max: MAX_NAME });
export const cleanMessage = (value: string): string =>
  neutralizeVisitorText(value, { multiline: true, max: MAX_MESSAGE });
export const cleanTitle = (value: string): string =>
  neutralizeVisitorText(value, { max: MAX_TITLE });

export interface BuiltEmail {
  subject: string;
  text: string;
}

export interface LeadNewEmailInput {
  brand: string;
  visitorName: string;
  visitorEmail: string | null;
  visitorPhone: string | null;
  listingTitle: string | null;
  message: string | null;
}

/** Aviso a la inmobiliaria: una consulta nueva (siempre en espanol: es para su equipo). */
export function buildLeadNewEmail(input: LeadNewEmailInput): BuiltEmail {
  const email =
    input.visitorEmail && isSafeAddress(input.visitorEmail) ? input.visitorEmail : "no informado";
  const phone =
    input.visitorPhone && /^\+[0-9]{8,15}$/.test(input.visitorPhone)
      ? input.visitorPhone
      : "no informado";
  const name = cleanName(input.visitorName) || "Sin nombre";
  const listing = input.listingTitle ? cleanTitle(input.listingTitle) : "Consulta general";
  const message = input.message ? cleanMessage(input.message) : "";
  const subject = input.listingTitle
    ? `Nueva consulta: ${cleanTitle(input.listingTitle).slice(0, 80)}`
    : "Nueva consulta desde tu sitio";
  const text = [
    `Recibiste una nueva consulta desde el sitio de ${neutralizeVisitorText(input.brand, { max: MAX_TITLE })}.`,
    "",
    `Nombre: ${name}`,
    `Email: ${email}`,
    `Teléfono: ${phone}`,
    `Publicación: ${listing}`,
    "",
    "Mensaje:",
    message || "(sin mensaje)",
    "",
    "Respondé cuanto antes: ingresá al panel de SmartProp, sección Leads.",
    "Este aviso es automático. El nombre y el mensaje fueron escritos por el visitante y se muestran como texto, sin enlaces.",
  ].join("\n");
  return { subject, text };
}

const CONFIRMATION_COPY: Record<
  ListingLocale,
  { subject: string; greeting: (name: string) => string; body: (brand: string) => string[] }
> = {
  es: {
    subject: "Recibimos tu consulta",
    greeting: (name) => `Hola ${name},`,
    body: (brand) => [
      `Recibimos tu consulta y ${brand} se va a comunicar con vos a la brevedad.`,
      "",
      "Este mensaje es automático: no hace falta que lo respondas.",
    ],
  },
  pt: {
    subject: "Recebemos sua consulta",
    greeting: (name) => `Olá ${name},`,
    body: (brand) => [
      `Recebemos sua consulta e ${brand} entrará em contato com você em breve.`,
      "",
      "Esta mensagem é automática: não é necessário respondê-la.",
    ],
  },
  en: {
    subject: "We received your inquiry",
    greeting: (name) => `Hello ${name},`,
    body: (brand) => [
      `We received your inquiry and ${brand} will get back to you shortly.`,
      "",
      "This is an automatic message: there is no need to reply to it.",
    ],
  },
};

export interface VisitorConfirmationInput {
  brand: string;
  visitorName: string;
  locale: ListingLocale | null;
}

/** Confirmacion al visitante en su idioma (por defecto, espanol). No repite el mensaje ni lleva enlaces. */
export function buildVisitorConfirmationEmail(input: VisitorConfirmationInput): BuiltEmail {
  const copy = CONFIRMATION_COPY[input.locale ?? "es"];
  const name = cleanName(input.visitorName) || "";
  const brand = neutralizeVisitorText(input.brand, { max: MAX_TITLE });
  return {
    subject: copy.subject,
    text: [copy.greeting(name).replace(/\s+,/, ","), "", ...copy.body(brand), "", brand].join("\n"),
  };
}

export interface AdminAlertEmailInput {
  alert:
    | "neighborhood.pending_review"
    | "revalidation.failed"
    | "superadmin_2fa_locked"
    | "email.delivery_failed";
  /** Solo identificadores y etiquetas tecnicas. */
  ids: Readonly<Record<string, string>>;
  /** `slug` del tenant de un aviso de tenant (nunca datos de contacto). */
  tenantSlug?: string | null;
}

const ALERT_COPY: Record<AdminAlertEmailInput["alert"], { subject: string; what: string }> = {
  "neighborhood.pending_review": {
    subject: "[SmartProp] Hay un barrio por revisar",
    what: "Una inmobiliaria propuso un barrio nuevo y espera revisión (backoffice: Catálogo).",
  },
  "revalidation.failed": {
    subject: "[SmartProp] Falló la revalidación de un sitio",
    what: "Se agotaron los reintentos de la revalidación del sitio de una inmobiliaria (backoffice: Cola de trabajos).",
  },
  superadmin_2fa_locked: {
    subject: "[SmartProp] Bloqueo del 2FA del superadmin",
    what: "El segundo factor de un superadmin se bloqueó por intentos fallidos.",
  },
  "email.delivery_failed": {
    subject: "[SmartProp] No se pudo enviar un email de leads",
    what: "Se agotaron los reintentos de un email de una consulta (backoffice: Cola de trabajos).",
  },
};

/** Alerta para el equipo de SmartProp: solo ids y etiquetas, jamas datos personales. */
export function buildAdminAlertEmail(input: AdminAlertEmailInput): BuiltEmail {
  const copy = ALERT_COPY[input.alert];
  const lines = [copy.what, ""];
  if (input.tenantSlug)
    lines.push(`Inmobiliaria: ${neutralizeVisitorText(input.tenantSlug, { max: 60 })}`);
  for (const [key, value] of Object.entries(input.ids)) {
    lines.push(`${key}: ${neutralizeVisitorText(value, { max: 80 })}`);
  }
  lines.push("", "Aviso automático de SmartProp.");
  return { subject: copy.subject, text: lines.join("\n") };
}
