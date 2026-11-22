import {
  overdueSchedule,
  type BillingEmailTemplate,
  type DayKey,
  type TenantStatus,
} from "@smartprop/shared";
import {
  neutralizeVisitorText,
  renderEmailHtml,
  SMARTPROP_EMAIL_THEME,
  type EmailTheme,
} from "../../integrations/email/index.js";
import type { BuiltEmail } from "./email-content.js";

/**
 * Contenido de los avisos de facturacion (M8-04, L11, D11). En espanol, con texto plano y HTML (layout comun con el tema de la
 * inmobiliaria destinataria; por defecto, azul SmartProp). El nombre de la inmobiliaria (razon social, escrita por un usuario)
 * pasa por `neutralizeVisitorText` (sin caracteres de control, sin angulos y SIN enlaces) y NUNCA va en el asunto. Las fechas
 * salen de `overdueSchedule` (el dia 0 es el primer dia sin cobertura). Ningun monto, id ni dato de pago en el texto. El unico
 * enlace es el boton opcional a la pantalla de suscripcion del panel (`panelUrl`, armado por el sistema).
 */

const MAX_NAME = 80;

/** `2026-11-12` -> `12/11/2026`. */
export function formatDay(day: DayKey): string {
  const [year, month, date] = day.split("-");
  return `${date}/${month}/${year}`;
}

export interface BillingEmailInput {
  template: BillingEmailTemplate;
  /** Razon social (puede ser `null`). */
  legalName: string | null;
  /** Ultimo dia cubierto. */
  currentPeriodEnd: DayKey | null;
  /** Tema de la inmobiliaria (por defecto, azul SmartProp). */
  theme?: EmailTheme;
  /** Enlace a la pantalla de suscripcion del panel; sin el, el aviso no lleva boton. */
  panelUrl?: string;
}

/** ¿Tiene sentido enviar este aviso con el estado ACTUAL del tenant? Evita avisar de algo que ya se resolvio (p. ej. un pago). */
export function isNoticeCurrent(template: BillingEmailTemplate, status: TenantStatus): boolean {
  switch (template) {
    case "subscription_past_due":
      return status !== "active" && status !== "provisioning";
    case "subscription_panel_blocked":
      return status === "blocked" || status === "site_suspended" || status === "canceled";
    case "subscription_site_suspended":
      return status === "site_suspended" || status === "canceled";
    case "subscription_canceled":
      return status === "canceled" || status === "purged";
    case "subscription_reactivated":
      return status === "active";
    case "export_ready":
      return true;
  }
}

const FOOTER = "Equipo de SmartProp";

/** Avisos que invitan a revisar la suscripcion: llevan el boton al panel (si hay `panelUrl`). */
const PANEL_BUTTON_LABEL: Partial<Record<BillingEmailTemplate, string>> = {
  subscription_past_due: "Revisar mi suscripción",
  subscription_panel_blocked: "Ir a la pantalla de pago",
  subscription_site_suspended: "Ir a la pantalla de pago",
};

export function buildBillingEmail(input: BillingEmailInput): BuiltEmail {
  const name = input.legalName ? neutralizeVisitorText(input.legalName, { max: MAX_NAME }) : "";
  const hello = name ? `Hola, equipo de ${name}:` : "Hola:";
  const schedule = input.currentPeriodEnd ? overdueSchedule(input.currentPeriodEnd) : null;
  const when = (pick: (s: NonNullable<typeof schedule>) => DayKey): string =>
    schedule ? formatDay(pick(schedule)) : "la fecha indicada en el panel";

  const make = (subject: string, lines: string[]): BuiltEmail => {
    const label = PANEL_BUTTON_LABEL[input.template];
    return {
      subject,
      text: [hello, "", ...lines, "", FOOTER].join("\n"),
      html: renderEmailHtml({
        theme: input.theme ?? SMARTPROP_EMAIL_THEME,
        title: subject,
        heading: subject,
        ...(lines[0] ? { preheader: lines[0] } : {}),
        blocks: [
          { kind: "paragraph", text: hello },
          ...lines.map((text) => ({ kind: "paragraph", text }) as const),
        ],
        ...(label && input.panelUrl ? { action: { label, url: input.panelUrl } } : {}),
        footerNote: "Enviado con SmartProp.",
      }),
    };
  };

  switch (input.template) {
    case "subscription_past_due":
      return make("No pudimos cobrar tu suscripción de SmartProp", [
        "No pudimos cobrar tu suscripción. Mercado Pago volverá a intentarlo; no hace falta que hagas nada si el pago se acredita.",
        `Si el cobro no se completa, el panel se bloqueará el ${when((s) => s.panelBlockOn)} y solo quedará disponible la pantalla de pago. Tu sitio y los avisos de consultas siguen funcionando.`,
        "Podés revisar el estado desde Suscripción en tu panel.",
      ]);
    case "subscription_panel_blocked":
      return make("Tu panel de SmartProp está bloqueado por falta de pago", [
        "Tu suscripción sigue impaga y el panel quedó bloqueado: solo podés ver la pantalla de pago.",
        `Tu sitio sigue online hasta el ${when((s) => s.siteSuspensionOn)}. Después de esa fecha mostrará un aviso de “temporalmente no disponible”.`,
        "Al acreditarse el pago, el panel se habilita de nuevo.",
      ]);
    case "subscription_site_suspended":
      return make("Tu sitio de SmartProp dejó de mostrarse", [
        "Por falta de pago, tu sitio dejó de mostrarse y ahora muestra un aviso de “temporalmente no disponible”.",
        `Si el pago se acredita antes del ${when((s) => s.cancellationOn)}, el sitio se reactiva. Pasada esa fecha la suscripción se da de baja.`,
      ]);
    case "subscription_canceled":
      return make("Tu suscripción de SmartProp fue dada de baja", [
        "Tu suscripción fue dada de baja por falta de pago y tu sitio dejó de estar publicado.",
        `Tus datos se conservan hasta el ${when((s) => s.purgeOn)}; después, los datos personales se anonimizan de forma irreversible. Podés pedir una exportación de tus datos o recontratar antes de esa fecha escribiéndonos.`,
      ]);
    case "subscription_reactivated":
      return make("Tu suscripción de SmartProp está al día", [
        "Recibimos tu pago y tu suscripción volvió a estar activa. El panel y tu sitio están disponibles con normalidad.",
      ]);
    case "export_ready":
      return make("Tu exportación de datos de SmartProp está lista", [
        "La exportación de tus datos fue generada y queda guardada de forma segura. El archivo se conserva 7 días y después se elimina.",
        "Este aviso no incluye el archivo ni un enlace de descarga. Para recibirlo, escribinos y coordinamos la entrega por un medio seguro.",
      ]);
  }
}
