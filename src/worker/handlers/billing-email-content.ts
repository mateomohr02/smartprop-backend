import {
  overdueSchedule,
  type BillingEmailTemplate,
  type DayKey,
  type TenantStatus,
} from "@smartprop/shared";
import { neutralizeVisitorText } from "../../integrations/email/index.js";
import type { BuiltEmail } from "./email-content.js";

/**
 * Contenido de los avisos de facturacion (M8-04, L11, D11). SOLO TEXTO PLANO en espanol, sin HTML ni enlaces generados con
 * texto de terceros. El nombre de la inmobiliaria (razon social, escrita por un usuario) pasa por `neutralizeVisitorText`
 * (sin caracteres de control, sin angulos y SIN enlaces) y NUNCA va en el asunto. Las fechas salen de `overdueSchedule`
 * (el dia 0 es el primer dia sin cobertura). Ningun monto, id ni dato de pago en el texto.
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

export function buildBillingEmail(input: BillingEmailInput): BuiltEmail {
  const name = input.legalName ? neutralizeVisitorText(input.legalName, { max: MAX_NAME }) : "";
  const hello = name ? `Hola, equipo de ${name}:` : "Hola:";
  const schedule = input.currentPeriodEnd ? overdueSchedule(input.currentPeriodEnd) : null;
  const when = (pick: (s: NonNullable<typeof schedule>) => DayKey): string =>
    schedule ? formatDay(pick(schedule)) : "la fecha indicada en el panel";

  switch (input.template) {
    case "subscription_past_due":
      return {
        subject: "No pudimos cobrar tu suscripción de SmartProp",
        text: [
          hello,
          "",
          "No pudimos cobrar tu suscripción. Mercado Pago volverá a intentarlo; no hace falta que hagas nada si el pago se acredita.",
          `Si el cobro no se completa, el panel se bloqueará el ${when((s) => s.panelBlockOn)} y solo quedará disponible la pantalla de pago. Tu sitio y los avisos de consultas siguen funcionando.`,
          "Podés revisar el estado desde Suscripción en tu panel.",
          "",
          FOOTER,
        ].join("\n"),
      };
    case "subscription_panel_blocked":
      return {
        subject: "Tu panel de SmartProp está bloqueado por falta de pago",
        text: [
          hello,
          "",
          "Tu suscripción sigue impaga y el panel quedó bloqueado: solo podés ver la pantalla de pago.",
          `Tu sitio sigue online hasta el ${when((s) => s.siteSuspensionOn)}. Después de esa fecha mostrará un aviso de “temporalmente no disponible”.`,
          "Al acreditarse el pago, el panel se habilita de nuevo.",
          "",
          FOOTER,
        ].join("\n"),
      };
    case "subscription_site_suspended":
      return {
        subject: "Tu sitio de SmartProp dejó de mostrarse",
        text: [
          hello,
          "",
          "Por falta de pago, tu sitio dejó de mostrarse y ahora muestra un aviso de “temporalmente no disponible”.",
          `Si el pago se acredita antes del ${when((s) => s.cancellationOn)}, el sitio se reactiva. Pasada esa fecha la suscripción se da de baja.`,
          "",
          FOOTER,
        ].join("\n"),
      };
    case "subscription_canceled":
      return {
        subject: "Tu suscripción de SmartProp fue dada de baja",
        text: [
          hello,
          "",
          "Tu suscripción fue dada de baja por falta de pago y tu sitio dejó de estar publicado.",
          `Tus datos se conservan hasta el ${when((s) => s.purgeOn)}; después, los datos personales se anonimizan de forma irreversible. Podés pedir una exportación de tus datos o recontratar antes de esa fecha escribiéndonos.`,
          "",
          FOOTER,
        ].join("\n"),
      };
    case "subscription_reactivated":
      return {
        subject: "Tu suscripción de SmartProp está al día",
        text: [
          hello,
          "",
          "Recibimos tu pago y tu suscripción volvió a estar activa. El panel y tu sitio están disponibles con normalidad.",
          "",
          FOOTER,
        ].join("\n"),
      };
    case "export_ready":
      return {
        subject: "Tu exportación de datos de SmartProp está lista",
        text: [
          hello,
          "",
          "La exportación de tus datos fue generada y queda guardada de forma segura. El archivo se conserva 7 días y después se elimina.",
          "Este aviso no incluye el archivo ni un enlace de descarga. Para recibirlo, escribinos y coordinamos la entrega por un medio seguro.",
          "",
          FOOTER,
        ].join("\n"),
      };
  }
}
