import {
  neutralizeVisitorText,
  renderEmailHtml,
  SMARTPROP_EMAIL_THEME,
  type EmailBlock,
  type EmailTheme,
} from "../../integrations/email/index.js";
import type { BuiltEmail } from "./email-content.js";

/**
 * Contenido de los emails de cuenta (D29): invitacion de usuario y recuperacion de contrasena. En espanol, con texto plano
 * y HTML (layout comun con el tema de la inmobiliaria del usuario; `theme` por defecto: azul SmartProp).
 * El asunto no lleva texto de terceros. El nombre de la persona y el de la inmobiliaria pasan por `neutralizeVisitorText`
 * (sin controles, sin angulos y SIN enlaces): el unico enlace del mensaje es el que arma el sistema (el boton y su copia visible).
 */

const MAX_NAME = 80;

/** Ruta de cada pantalla de `apps/smartprop` (basePath `/smartprop`). El token va en el parametro `token`. */
export const RESET_PASSWORD_PATH = "/smartprop/restablecer";
export const ACCEPT_INVITATION_PATH = "/smartprop/invitacion";
export const FORGOT_PASSWORD_PATH = "/smartprop/recuperar";

export type BuiltAccountEmail = BuiltEmail;

/** Minutos de vigencia que se dicen en el texto (el valor real lo fija el handler). */
export function minutesOf(ttlMs: number): number {
  return Math.max(1, Math.round(ttlMs / 60_000));
}

/** `base` es el origen (sin barra final); el token es opaco (base64url) y no necesita escape, pero se codifica igual. */
export function buildAuthLink(base: string, path: string, token?: string): string {
  const url = `${base.replace(/\/+$/, "")}${path}`;
  return token === undefined ? url : `${url}?token=${encodeURIComponent(token)}`;
}

const ROLE_LABELS: Record<string, string> = {
  owner: "titular",
  admin: "administrador",
  agent: "agente",
};

const clean = (value: string): string => neutralizeVisitorText(value, { max: MAX_NAME });

const TEAM = "Equipo de SmartProp";

interface HtmlParts {
  theme: EmailTheme | undefined;
  subject: string;
  greeting: string;
  blocks: EmailBlock[];
  action?: { label: string; url: string };
}

function accountHtml(parts: HtmlParts): string {
  const first = parts.blocks.find((block) => block.kind === "paragraph");
  return renderEmailHtml({
    theme: parts.theme ?? SMARTPROP_EMAIL_THEME,
    title: parts.subject,
    heading: parts.subject,
    ...(first && first.kind === "paragraph" ? { preheader: first.text } : {}),
    blocks: [{ kind: "paragraph", text: parts.greeting }, ...parts.blocks],
    ...(parts.action ? { action: parts.action } : {}),
    footerNote: "Enviado con SmartProp.",
  });
}

export interface PasswordResetEmailInput {
  name: string;
  tenantName: string;
  link: string;
  ttlMs: number;
  /** Tema de la inmobiliaria del usuario (por defecto, azul SmartProp). */
  theme?: EmailTheme;
}

export function buildPasswordResetEmail(input: PasswordResetEmailInput): BuiltEmail {
  const name = clean(input.name);
  const tenant = clean(input.tenantName);
  const subject = "Restablecé tu contraseña de SmartProp";
  const greeting = name ? `Hola, ${name}:` : "Hola:";
  const what = `Recibimos un pedido para cambiar la contraseña de tu cuenta de SmartProp${tenant ? ` (${tenant})` : ""}.`;
  const how = `Elegí una contraseña nueva desde este enlace. Vale ${String(minutesOf(input.ttlMs))} minutos y se puede usar una sola vez:`;
  const ignore =
    "Si no lo pediste vos, ignorá este email: tu contraseña no cambia y el enlace deja de servir solo.";
  return {
    subject,
    text: [greeting, "", what, "", how, "", input.link, "", ignore, "", TEAM].join("\n"),
    html: accountHtml({
      theme: input.theme,
      subject,
      greeting,
      blocks: [
        { kind: "paragraph", text: what },
        {
          kind: "paragraph",
          text: `Elegí una contraseña nueva con el botón. Vale ${String(minutesOf(input.ttlMs))} minutos y se puede usar una sola vez.`,
        },
        { kind: "note", text: ignore },
      ],
      action: { label: "Elegir una contraseña nueva", url: input.link },
    }),
  };
}

export interface InvitationEmailInput {
  name: string;
  tenantName: string;
  role: string;
  link: string;
  ttlMs: number;
  /** Tema de la inmobiliaria que invita (por defecto, azul SmartProp). */
  theme?: EmailTheme;
}

export function buildInvitationEmail(input: InvitationEmailInput): BuiltEmail {
  const name = clean(input.name);
  const tenant = clean(input.tenantName);
  const role = ROLE_LABELS[input.role];
  const subject = "Te invitaron a SmartProp";
  const greeting = name ? `Hola, ${name}:` : "Hola:";
  const what = `Te invitaron a sumarte al equipo de ${tenant || "tu inmobiliaria"} en SmartProp${role ? ` con el rol de ${role}` : ""}.`;
  const how = `Activá tu cuenta y elegí tu contraseña desde este enlace. Vale ${String(minutesOf(input.ttlMs))} minutos y se puede usar una sola vez:`;
  const ignore =
    "Si no esperabas esta invitación, ignorá este email. Si el enlace venció, pedile a quien te invitó que te invite de nuevo.";
  return {
    subject,
    text: [greeting, "", what, "", how, "", input.link, "", ignore, "", TEAM].join("\n"),
    html: accountHtml({
      theme: input.theme,
      subject,
      greeting,
      blocks: [
        { kind: "paragraph", text: what },
        {
          kind: "paragraph",
          text: `Activá tu cuenta y elegí tu contraseña con el botón. Vale ${String(minutesOf(input.ttlMs))} minutos y se puede usar una sola vez.`,
        },
        { kind: "note", text: ignore },
      ],
      action: { label: "Activar mi cuenta", url: input.link },
    }),
  };
}

export interface PasswordChangedEmailInput {
  name: string;
  tenantName: string;
  /** Enlace a la pantalla de recuperacion (sin token). */
  recoverLink: string;
  theme?: EmailTheme;
}

/** Aviso al usuario de que su contraseña cambio (sin enlace con token). */
export function buildPasswordChangedEmail(input: PasswordChangedEmailInput): BuiltEmail {
  const name = clean(input.name);
  const tenant = clean(input.tenantName);
  const subject = "Cambiaste tu contraseña de SmartProp";
  const greeting = name ? `Hola, ${name}:` : "Hola:";
  const what = `La contraseña de tu cuenta de SmartProp${tenant ? ` (${tenant})` : ""} se cambió y cerramos todas tus sesiones abiertas.`;
  const fine = "Si fuiste vos, no tenés que hacer nada: ingresá con la contraseña nueva.";
  const notMe =
    "Si no fuiste vos, pedí un enlace para elegir otra contraseña y avisale al titular de la inmobiliaria:";
  return {
    subject,
    text: [greeting, "", what, "", fine, notMe, "", input.recoverLink, "", TEAM].join("\n"),
    html: accountHtml({
      theme: input.theme,
      subject,
      greeting,
      blocks: [
        { kind: "paragraph", text: what },
        { kind: "paragraph", text: fine },
        {
          kind: "paragraph",
          text: "Si no fuiste vos, pedí un enlace para elegir otra contraseña y avisale al titular de la inmobiliaria.",
        },
      ],
      action: { label: "Elegir otra contraseña", url: input.recoverLink },
    }),
  };
}

export interface OwnershipTransferredEmailInput {
  kind: "previous_owner" | "new_owner";
  name: string;
  tenantName: string;
  theme?: EmailTheme;
}

/** Aviso de transferencia de la titularidad al nuevo y al anterior titular (no nombra a la otra persona). */
export function buildOwnershipTransferredEmail(input: OwnershipTransferredEmailInput): BuiltEmail {
  const name = clean(input.name);
  const tenant = clean(input.tenantName) || "tu inmobiliaria";
  const body =
    input.kind === "new_owner"
      ? [
          `Ahora sos el titular de ${tenant} en SmartProp: te transfirieron la titularidad de la cuenta.`,
          "Podés gestionar usuarios, la suscripción y los datos de la inmobiliaria desde el panel.",
        ]
      : [
          `La titularidad de ${tenant} en SmartProp se transfirió a otra persona del equipo.`,
          "Tu rol ahora es administrador y cerramos tus sesiones abiertas: volvé a iniciar sesión para seguir usando el panel.",
        ];
  const subject =
    input.kind === "new_owner"
      ? "Ahora sos el titular de la cuenta de SmartProp"
      : "Se transfirió la titularidad de la cuenta de SmartProp";
  const greeting = name ? `Hola, ${name}:` : "Hola:";
  const ignore = "Si no esperabas este cambio, escribinos de inmediato respondiendo a este email.";
  return {
    subject,
    text: [greeting, "", ...body, "", ignore, "", TEAM].join("\n"),
    html: accountHtml({
      theme: input.theme,
      subject,
      greeting,
      blocks: [
        ...body.map((text) => ({ kind: "paragraph", text }) as const),
        { kind: "note", text: ignore },
      ],
    }),
  };
}
