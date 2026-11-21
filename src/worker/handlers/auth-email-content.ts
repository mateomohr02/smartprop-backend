import { neutralizeVisitorText } from "../../integrations/email/index.js";
import type { BuiltEmail } from "./email-content.js";

/**
 * Contenido de los emails de cuenta (D29): invitacion de usuario y recuperacion de contrasena. SOLO TEXTO PLANO en espanol.
 * El asunto no lleva texto de terceros. El nombre de la persona y el de la inmobiliaria pasan por `neutralizeVisitorText`
 * (sin controles, sin angulos y SIN enlaces): el unico enlace del mensaje es el que arma el sistema.
 */

const MAX_NAME = 80;

/** Ruta de cada pantalla de `apps/smartprop` (basePath `/smartprop`). El token va en el parametro `token`. */
export const RESET_PASSWORD_PATH = "/smartprop/restablecer";
export const ACCEPT_INVITATION_PATH = "/smartprop/invitacion";

/** Minutos de vigencia que se dicen en el texto (el valor real lo fija el handler). */
export function minutesOf(ttlMs: number): number {
  return Math.max(1, Math.round(ttlMs / 60_000));
}

/** `base` es el origen (sin barra final); el token es opaco (base64url) y no necesita escape, pero se codifica igual. */
export function buildAuthLink(base: string, path: string, token: string): string {
  return `${base.replace(/\/+$/, "")}${path}?token=${encodeURIComponent(token)}`;
}

const ROLE_LABELS: Record<string, string> = {
  owner: "titular",
  admin: "administrador",
  agent: "agente",
};

const clean = (value: string): string => neutralizeVisitorText(value, { max: MAX_NAME });

export interface PasswordResetEmailInput {
  name: string;
  tenantName: string;
  link: string;
  ttlMs: number;
}

export function buildPasswordResetEmail(input: PasswordResetEmailInput): BuiltEmail {
  const name = clean(input.name);
  const tenant = clean(input.tenantName);
  return {
    subject: "Restablecé tu contraseña de SmartProp",
    text: [
      name ? `Hola, ${name}:` : "Hola:",
      "",
      `Recibimos un pedido para cambiar la contraseña de tu cuenta de SmartProp${tenant ? ` (${tenant})` : ""}.`,
      "",
      `Elegí una contraseña nueva desde este enlace. Vale ${String(minutesOf(input.ttlMs))} minutos y se puede usar una sola vez:`,
      "",
      input.link,
      "",
      "Si no lo pediste vos, ignorá este email: tu contraseña no cambia y el enlace deja de servir solo.",
      "",
      "Equipo de SmartProp",
    ].join("\n"),
  };
}

export interface InvitationEmailInput {
  name: string;
  tenantName: string;
  role: string;
  link: string;
  ttlMs: number;
}

export function buildInvitationEmail(input: InvitationEmailInput): BuiltEmail {
  const name = clean(input.name);
  const tenant = clean(input.tenantName);
  const role = ROLE_LABELS[input.role];
  return {
    subject: "Te invitaron a SmartProp",
    text: [
      name ? `Hola, ${name}:` : "Hola:",
      "",
      `Te invitaron a sumarte al equipo de ${tenant || "tu inmobiliaria"} en SmartProp${role ? ` con el rol de ${role}` : ""}.`,
      "",
      `Activá tu cuenta y elegí tu contraseña desde este enlace. Vale ${String(minutesOf(input.ttlMs))} minutos y se puede usar una sola vez:`,
      "",
      input.link,
      "",
      "Si no esperabas esta invitación, ignorá este email. Si el enlace venció, pedile a quien te invitó que te invite de nuevo.",
      "",
      "Equipo de SmartProp",
    ].join("\n"),
  };
}
