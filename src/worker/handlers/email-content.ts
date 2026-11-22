import type { ListingLocale } from "@smartprop/shared";
import {
  isSafeAddress,
  LINK_PLACEHOLDER,
  neutralizeVisitorText,
  renderEmailHtml,
  SMARTPROP_EMAIL_THEME,
  type EmailBlock,
  type EmailTheme,
  type NeutralizeOptions,
} from "../../integrations/email/index.js";

/**
 * Contenido de los emails (M5-03). SEGURIDAD DE CONTENIDO (SEC-06; criterios de aceptacion de M5-02):
 * - Cada plantilla devuelve texto plano Y un HTML con el estilo de la inmobiliaria (layout comun
 *   `integrations/email/html-layout.ts`): todo texto se neutraliza (abajo) y ADEMAS se escapa al armar el HTML, asi que nada
 *   de lo que escribe el visitante llega como marcado. Los colores salen de `EmailTheme` (ya filtrados por `resolveEmailTheme`).
 * - `neutralizeVisitorText` limpia nombre y mensaje: sin caracteres de control ni de direccion de lectura, sin
 *   angulos (`<`, `>` pasan a `‹`, `›`) y SIN ENLACES (URL, `www.`, dominios, `mailto:`/`javascript:`...): cada uno se
 *   reemplaza por `[enlace omitido]`, para que ningun cliente de correo los convierta en un enlace clickeable.
 * - El asunto y el remitente NUNCA llevan texto del visitante (evita inyeccion de cabeceras y suplantacion).
 * - La confirmacion al visitante no repite su mensaje.
 */

export { LINK_PLACEHOLDER, neutralizeVisitorText, type NeutralizeOptions };

const MAX_NAME = 120;
const MAX_MESSAGE = 2_000;
const MAX_TITLE = 120;

export const cleanName = (value: string): string => neutralizeVisitorText(value, { max: MAX_NAME });
export const cleanMessage = (value: string): string =>
  neutralizeVisitorText(value, { multiline: true, max: MAX_MESSAGE });
export const cleanTitle = (value: string): string =>
  neutralizeVisitorText(value, { max: MAX_TITLE });

export interface BuiltEmail {
  subject: string;
  text: string;
  /** Version con el estilo de la inmobiliaria (o de SmartProp). */
  html: string;
}

/** Partes comunes de un HTML de email: el tema por defecto es el azul SmartProp. */
export type { EmailBlock, EmailTheme };

export interface LeadNewEmailInput {
  brand: string;
  visitorName: string;
  visitorEmail: string | null;
  visitorPhone: string | null;
  listingTitle: string | null;
  message: string | null;
  /** Tema de la inmobiliaria (por defecto, azul SmartProp). */
  theme?: EmailTheme;
  /** Enlace de la pantalla de consultas del panel; sin el, el email no lleva boton. */
  panelUrl?: string;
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
  const brandText = neutralizeVisitorText(input.brand, { max: MAX_TITLE });
  const html = renderEmailHtml({
    theme: input.theme ?? SMARTPROP_EMAIL_THEME,
    title: subject,
    heading: "Nueva consulta",
    preheader: `${name}: ${listing}`,
    blocks: [
      { kind: "paragraph", text: `Recibiste una nueva consulta desde el sitio de ${brandText}.` },
      {
        kind: "fields",
        rows: [
          { label: "Nombre", value: name },
          { label: "Email", value: email },
          { label: "Teléfono", value: phone },
          { label: "Publicación", value: listing },
        ],
      },
      { kind: "quote", label: "Mensaje", text: message || "(sin mensaje)" },
      {
        kind: "paragraph",
        text: "Respondé cuanto antes: ingresá al panel de SmartProp, sección Leads.",
      },
      {
        kind: "note",
        text: "El nombre y el mensaje fueron escritos por el visitante y se muestran como texto, sin enlaces.",
      },
    ],
    ...(input.panelUrl
      ? { action: { label: "Ver consultas en el panel", url: input.panelUrl } }
      : {}),
    footerNote: "Este aviso es automático.",
  });
  return { subject, text, html };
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
  /** Tema de la inmobiliaria (por defecto, azul SmartProp). */
  theme?: EmailTheme;
}

/** Confirmacion al visitante en su idioma (por defecto, espanol). No repite el mensaje ni lleva enlaces. */
export function buildVisitorConfirmationEmail(input: VisitorConfirmationInput): BuiltEmail {
  const copy = CONFIRMATION_COPY[input.locale ?? "es"];
  const name = cleanName(input.visitorName) || "";
  const brand = neutralizeVisitorText(input.brand, { max: MAX_TITLE });
  const greeting = copy.greeting(name).replace(/\s+,/, ",");
  const [lead, , automatic] = copy.body(brand);
  return {
    subject: copy.subject,
    text: [greeting, "", ...copy.body(brand), "", brand].join("\n"),
    html: renderEmailHtml({
      theme: input.theme ?? SMARTPROP_EMAIL_THEME,
      lang: input.locale ?? "es",
      title: copy.subject,
      heading: copy.subject,
      preheader: lead ?? copy.subject,
      blocks: [
        { kind: "paragraph", text: greeting },
        { kind: "paragraph", text: lead ?? "" },
        ...(automatic ? [{ kind: "note", text: automatic } as const] : []),
      ],
    }),
  };
}

export interface AdminAlertEmailInput {
  alert:
    | "neighborhood.pending_review"
    | "revalidation.failed"
    | "superadmin_2fa_locked"
    | "email.delivery_failed"
    | "commercial_inquiry.new"
    | "export.requested"
    | "export.downloaded";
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
  "commercial_inquiry.new": {
    subject: "[SmartProp] Nueva consulta comercial",
    what: "Alguien escribió desde el formulario de contacto de smartbusiness.ar (backoffice: Consultas comerciales).",
  },
  "export.requested": {
    subject: "[SmartProp] Se solicitó una exportación de datos",
    what: "El superadmin solicitó la exportación de los datos de una inmobiliaria (D25). Revisá que corresponda a un pedido de la inmobiliaria.",
  },
  "export.downloaded": {
    subject: "[SmartProp] Se descargó una exportación de datos",
    what: "El superadmin descargó el archivo de exportación de una inmobiliaria (D25). Cada pedido admite 3 descargas como máximo.",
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
  const rows: Array<{ label: string; value: string }> = [];
  if (input.tenantSlug) {
    rows.push({
      label: "Inmobiliaria",
      value: neutralizeVisitorText(input.tenantSlug, { max: 60 }),
    });
  }
  for (const [key, value] of Object.entries(input.ids)) {
    rows.push({ label: key, value: neutralizeVisitorText(value, { max: 80 }) });
  }
  const html = renderEmailHtml({
    theme: SMARTPROP_EMAIL_THEME,
    title: copy.subject,
    heading: "Aviso para el equipo",
    preheader: copy.what,
    blocks: [
      { kind: "paragraph", text: copy.what },
      ...(rows.length > 0 ? [{ kind: "fields", rows } as const] : []),
    ],
    footerNote: "Aviso automático de SmartProp.",
  });
  return { subject: copy.subject, text: lines.join("\n"), html };
}

export interface CommercialInquiryEmailInput {
  inquiryId: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  message: string | null;
}

/**
 * Aviso al equipo de SmartProp de una consulta comercial nueva (M10-02). Texto plano y HTML (azul SmartProp), con todo lo que escribio la persona
 * NEUTRALIZADO (`neutralizeVisitorText`: sin controles ni angulos ni enlaces); el email y el telefono solo se muestran si tienen forma
 * valida. El asunto no lleva texto de la persona. Una consulta ya anonimizada no trae datos y el aviso lo dice.
 */
export function buildCommercialInquiryEmail(input: CommercialInquiryEmailInput): BuiltEmail {
  const copy = ALERT_COPY["commercial_inquiry.new"];
  const email = input.email && isSafeAddress(input.email) ? input.email : "no informado";
  const phone =
    input.phone && /^[+0-9 ()-]{6,30}$/.test(input.phone) ? input.phone : "no informado";
  const lines = [copy.what, ""];
  if (input.name === null && input.message === null) {
    lines.push(
      "La consulta ya fue anonimizada (retención de 90 días): no quedan datos de contacto.",
    );
  } else {
    lines.push(
      `Nombre: ${input.name ? cleanName(input.name) : "Sin nombre"}`,
      `Email: ${email}`,
      `Teléfono: ${phone}`,
      "",
      "Mensaje:",
      input.message ? cleanMessage(input.message) : "(sin mensaje)",
    );
  }
  lines.push("", `Consulta: ${input.inquiryId}`, "", "Aviso automático de SmartProp.");
  const blocks: EmailBlock[] = [{ kind: "paragraph", text: copy.what }];
  if (input.name === null && input.message === null) {
    blocks.push({
      kind: "paragraph",
      text: "La consulta ya fue anonimizada (retención de 90 días): no quedan datos de contacto.",
    });
  } else {
    blocks.push(
      {
        kind: "fields",
        rows: [
          { label: "Nombre", value: input.name ? cleanName(input.name) : "Sin nombre" },
          { label: "Email", value: email },
          { label: "Teléfono", value: phone },
        ],
      },
      {
        kind: "quote",
        label: "Mensaje",
        text: input.message ? cleanMessage(input.message) : "(sin mensaje)",
      },
    );
  }
  blocks.push({ kind: "note", text: `Consulta: ${input.inquiryId}` });
  return {
    subject: copy.subject,
    text: lines.join("\n"),
    html: renderEmailHtml({
      theme: SMARTPROP_EMAIL_THEME,
      title: copy.subject,
      heading: "Nueva consulta comercial",
      preheader: copy.what,
      blocks,
      footerNote: "Aviso automático de SmartProp.",
    }),
  };
}
