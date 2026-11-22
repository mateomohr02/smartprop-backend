/**
 * Vista previa de los emails: renderiza CADA plantilla con dos temas de ejemplo (y las del equipo de SmartProp con el azul por
 * defecto) a HTML en `apps/api/.email-preview/` (ignorada por git), para revisarlas en un navegador.
 *
 *   pnpm --filter @smartprop/api exec tsx scripts/preview-emails.ts
 *
 * No envia nada ni lee el entorno ni la base: usa solo datos ficticios. El logo del segundo tema es un SVG embebido (data URI)
 * porque no hay Cloudinary en la vista previa; en los emails reales el logo siempre sale de `buildEmailLogoUrl`.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BillingEmailTemplate } from "@smartprop/shared";
import {
  SMARTPROP_EMAIL_THEME,
  escapeHtml,
  type EmailTheme,
} from "../src/integrations/email/index.js";
import {
  buildInvitationEmail,
  buildOwnershipTransferredEmail,
  buildPasswordChangedEmail,
  buildPasswordResetEmail,
} from "../src/worker/handlers/auth-email-content.js";
import { buildBillingEmail } from "../src/worker/handlers/billing-email-content.js";
import {
  buildAdminAlertEmail,
  buildCommercialInquiryEmail,
  buildLeadNewEmail,
  buildVisitorConfirmationEmail,
  type BuiltEmail,
} from "../src/worker/handlers/email-content.js";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", ".email-preview");

const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="48" viewBox="0 0 180 48"><rect width="48" height="48" rx="8" fill="#1A1A1A"/><path d="M10 26 24 12l14 14v12H10z" fill="#FFC400"/><text x="56" y="31" font-family="Arial" font-size="20" font-weight="700" fill="#1A1A1A">MOHR</text></svg>`;

const THEMES: Record<string, EmailTheme> = {
  "alfa-rojo": {
    primary: "#B5121B",
    onPrimary: "#FFFFFF",
    brandName: "Inmobiliaria Alfa",
    logoUrl: null,
  },
  "mohr-amarillo-logo": {
    primary: "#FFC400",
    onPrimary: "#1A1A1A",
    brandName: "Mohr Propiedades",
    logoUrl: `data:image/svg+xml;utf8,${encodeURIComponent(LOGO_SVG)}`,
  },
};

const APP = "https://smartbusiness.ar";
const LINK = `${APP}/smartprop/restablecer?token=EJEMPLO_DE_TOKEN`;
const BILLING: BillingEmailTemplate[] = [
  "subscription_past_due",
  "subscription_panel_blocked",
  "subscription_site_suspended",
  "subscription_canceled",
  "subscription_reactivated",
  "export_ready",
];

function tenantEmails(theme: EmailTheme): Record<string, BuiltEmail> {
  const emails: Record<string, BuiltEmail> = {
    "lead-nuevo": buildLeadNewEmail({
      brand: theme.brandName,
      visitorName: "Juana Pérez",
      visitorEmail: "juana@example.com",
      visitorPhone: "+5493434123456",
      listingTitle: "Casa con pileta en Crespo",
      message:
        "Hola, ¿se puede visitar el sábado por la mañana?\nTambién quisiera saber si aceptan mascotas.",
      theme,
      panelUrl: `${APP}/smartprop/panel/leads`,
    }),
    "lead-nuevo-hostil": buildLeadNewEmail({
      brand: theme.brandName,
      visitorName: "<b>Eve</b> https://malo.example.net",
      visitorEmail: null,
      visitorPhone: null,
      listingTitle: null,
      message: `<script>alert(1)</script> mire https://evil.example.test/phish "mailto:robo@example.com"`,
      theme,
      panelUrl: `${APP}/smartprop/panel/leads`,
    }),
    "confirmacion-es": buildVisitorConfirmationEmail({
      brand: theme.brandName,
      visitorName: "Juana Pérez",
      locale: "es",
      theme,
    }),
    "confirmacion-pt": buildVisitorConfirmationEmail({
      brand: theme.brandName,
      visitorName: "Juana Pérez",
      locale: "pt",
      theme,
    }),
    invitacion: buildInvitationEmail({
      name: "Nora Nueva",
      tenantName: theme.brandName,
      role: "agent",
      link: `${APP}/smartprop/invitacion?token=EJEMPLO_DE_TOKEN`,
      ttlMs: 30 * 60_000,
      theme,
    }),
    recuperacion: buildPasswordResetEmail({
      name: "Ana Pérez",
      tenantName: theme.brandName,
      link: LINK,
      ttlMs: 30 * 60_000,
      theme,
    }),
    "contrasena-cambiada": buildPasswordChangedEmail({
      name: "Ana Pérez",
      tenantName: theme.brandName,
      recoverLink: `${APP}/smartprop/recuperar`,
      theme,
    }),
    "titularidad-nuevo": buildOwnershipTransferredEmail({
      kind: "new_owner",
      name: "Ana Pérez",
      tenantName: theme.brandName,
      theme,
    }),
    "titularidad-anterior": buildOwnershipTransferredEmail({
      kind: "previous_owner",
      name: "Luis Gómez",
      tenantName: theme.brandName,
      theme,
    }),
  };
  for (const template of BILLING) {
    emails[`suscripcion-${template.replace(/^subscription_/, "").replace(/_/g, "-")}`] =
      buildBillingEmail({
        template,
        legalName: `${theme.brandName} S.A.`,
        currentPeriodEnd: "2026-11-27",
        theme,
        panelUrl: `${APP}/smartprop/panel/suscripcion`,
      });
  }
  return emails;
}

const TEAM: Record<string, BuiltEmail> = {
  "alerta-revalidacion": buildAdminAlertEmail({
    alert: "revalidation.failed",
    ids: { propertyId: "11111111-1111-4111-8111-111111111111" },
    tenantSlug: "inmobiliaria-alfa",
  }),
  "alerta-2fa": buildAdminAlertEmail({
    alert: "superadmin_2fa_locked",
    ids: { userId: "22222222-2222-4222-8222-222222222222", kind: "lock_first" },
  }),
  "consulta-comercial": buildCommercialInquiryEmail({
    inquiryId: "33333333-3333-4333-8333-333333333333",
    name: "Marcos Díaz",
    email: "marcos@example.com",
    phone: "+5491122334455",
    message: "Hola, quiero un sitio para mi inmobiliaria en Paraná.",
  }),
};

rmSync(OUT, { recursive: true, force: true });
const index: Array<{ group: string; name: string; file: string; subject: string }> = [];

function save(group: string, files: Record<string, BuiltEmail>): void {
  const dir = join(OUT, group);
  mkdirSync(dir, { recursive: true });
  for (const [name, email] of Object.entries(files)) {
    writeFileSync(join(dir, `${name}.html`), email.html, "utf8");
    writeFileSync(join(dir, `${name}.txt`), `${email.subject}\n\n${email.text}\n`, "utf8");
    index.push({ group, name, file: `${group}/${name}.html`, subject: email.subject });
  }
}

for (const [group, theme] of Object.entries(THEMES)) save(group, tenantEmails(theme));
save("smartprop-azul", {
  ...tenantEmails({ ...SMARTPROP_EMAIL_THEME, brandName: "Inmobiliaria sin sitio publicado" }),
  ...TEAM,
});

const rows = index
  .map(
    (item) =>
      `<li>${escapeHtml(item.group)} · <a href="${escapeHtml(item.file)}">${escapeHtml(item.name)}</a> — ${escapeHtml(item.subject)}</li>`,
  )
  .join("\n");
writeFileSync(
  join(OUT, "index.html"),
  `<!doctype html><meta charset="utf-8"><title>Vista previa de emails</title><ul>${rows}</ul>`,
  "utf8",
);
process.stdout.write(`${String(index.length)} emails en ${OUT}
`);
