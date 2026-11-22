import type { BillingEmailTemplate } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import type { EmailTheme } from "../../integrations/email/index.js";
import {
  buildInvitationEmail,
  buildOwnershipTransferredEmail,
  buildPasswordChangedEmail,
  buildPasswordResetEmail,
} from "./auth-email-content.js";
import { buildBillingEmail } from "./billing-email-content.js";
import {
  buildAdminAlertEmail,
  buildCommercialInquiryEmail,
  buildLeadNewEmail,
  buildVisitorConfirmationEmail,
  type BuiltEmail,
} from "./email-content.js";

/**
 * Cada plantilla devuelve ademas del texto un HTML con el tema: el color de la inmobiliaria en el encabezado y el boton, nunca
 * el de otra, el azul SmartProp sin tema, y todo texto hostil escapado.
 */
const ALFA: EmailTheme = {
  primary: "#B5121B",
  onPrimary: "#FFFFFF",
  brandName: "Inmobiliaria Alfa",
  logoUrl: null,
};
const LINK = "https://app.example.com/smartprop/x?token=T";
const PANEL = "https://app.example.com/smartprop/panel/leads";
const EVIL = `<script>alert(1)</script><img src=x onerror=alert(2)>`;

interface Case {
  name: string;
  build: (theme: EmailTheme | undefined) => BuiltEmail;
  /** La plantilla lleva boton con el color primario. */
  hasButton: boolean;
}

const BILLING: BillingEmailTemplate[] = [
  "subscription_past_due",
  "subscription_panel_blocked",
  "subscription_site_suspended",
  "subscription_canceled",
  "subscription_reactivated",
  "export_ready",
];

const withTheme = <T extends object>(input: T, theme: EmailTheme | undefined): T =>
  theme ? { ...input, theme } : input;

const CASES: Case[] = [
  {
    name: "lead_new",
    hasButton: true,
    build: (theme) =>
      buildLeadNewEmail(
        withTheme(
          {
            brand: "Alfa",
            visitorName: "Juana",
            visitorEmail: "juana@example.com",
            visitorPhone: "+5493434123456",
            listingTitle: "Casa",
            message: "Hola",
            panelUrl: PANEL,
          },
          theme,
        ),
      ),
  },
  {
    name: "lead_visitor_confirmation",
    hasButton: false,
    build: (theme) =>
      buildVisitorConfirmationEmail(
        withTheme({ brand: "Alfa", visitorName: "Juana", locale: "es" as const }, theme),
      ),
  },
  {
    name: "password_reset",
    hasButton: true,
    build: (theme) =>
      buildPasswordResetEmail(
        withTheme({ name: "Ana", tenantName: "Alfa", link: LINK, ttlMs: 1_800_000 }, theme),
      ),
  },
  {
    name: "user_invitation",
    hasButton: true,
    build: (theme) =>
      buildInvitationEmail(
        withTheme(
          { name: "Ana", tenantName: "Alfa", role: "agent", link: LINK, ttlMs: 1_800_000 },
          theme,
        ),
      ),
  },
  {
    name: "password_changed",
    hasButton: true,
    build: (theme) =>
      buildPasswordChangedEmail(
        withTheme({ name: "Ana", tenantName: "Alfa", recoverLink: LINK }, theme),
      ),
  },
  {
    name: "ownership_transferred",
    hasButton: false,
    build: (theme) =>
      buildOwnershipTransferredEmail(
        withTheme({ kind: "new_owner" as const, name: "Ana", tenantName: "Alfa" }, theme),
      ),
  },
  ...BILLING.map((template): Case => ({
    name: `billing:${template}`,
    hasButton:
      template === "subscription_past_due" ||
      template === "subscription_panel_blocked" ||
      template === "subscription_site_suspended",
    build: (theme) =>
      buildBillingEmail(
        withTheme(
          {
            template,
            legalName: "Alfa SA",
            currentPeriodEnd: "2026-11-27" as const,
            panelUrl: "https://app.example.com/smartprop/panel/suscripcion",
          },
          theme,
        ),
      ),
  })),
];

describe("plantillas de email · HTML con el tema", () => {
  it.each(CASES)(
    "$name: encabezado (y boton) con el color de la inmobiliaria, texto plano intacto",
    (c) => {
      const mail = c.build(ALFA);
      expect(mail.text.length).toBeGreaterThan(0);
      expect(mail.html).toContain('bgcolor="#B5121B"');
      expect(mail.html).not.toContain("#0046CE");
      expect(mail.html).toContain("Inmobiliaria Alfa");
      const buttons = mail.html.match(/<td align="center" bgcolor="#B5121B"/g) ?? [];
      expect(buttons).toHaveLength(c.hasButton ? 1 : 0);
      // Texto plano: nunca marcado.
      expect(mail.text).not.toMatch(/<[a-z!/]/i);
    },
  );

  it.each(CASES)("$name: sin tema usa el azul SmartProp con texto blanco", (c) => {
    const mail = c.build(undefined);
    expect(mail.html).toContain('bgcolor="#0046CE"');
    expect(mail.html).not.toContain("#B5121B");
    if (c.hasButton) expect(mail.html).toMatch(/color:#FFFFFF;text-decoration:none/);
  });

  it.each(CASES)("$name: el boton lleva el onPrimary del tema (contraste AA)", (c) => {
    if (!c.hasButton) return;
    const mail = c.build({ ...ALFA, primary: "#FFEB3B", onPrimary: "#1A1A1A" });
    expect(mail.html).toMatch(/color:#1A1A1A;text-decoration:none/);
  });

  it("alertas al equipo y consulta comercial: siempre azul SmartProp", () => {
    const alert = buildAdminAlertEmail({
      alert: "revalidation.failed",
      ids: { propertyId: "11111111-1111-4111-8111-111111111111" },
      tenantSlug: "alfa",
    });
    expect(alert.html).toContain('bgcolor="#0046CE"');
    expect(alert.html).toContain("alfa");
    const inquiry = buildCommercialInquiryEmail({
      inquiryId: "22222222-2222-4222-8222-222222222222",
      name: "Ana",
      email: "ana@example.com",
      phone: "+5493434123456",
      message: "Hola",
    });
    expect(inquiry.html).toContain('bgcolor="#0046CE"');
    const anonymized = buildCommercialInquiryEmail({
      inquiryId: "22222222-2222-4222-8222-222222222222",
      name: null,
      email: null,
      phone: null,
      message: null,
    });
    expect(anonymized.html).toContain("anonimizada");
  });

  it("lo que escribe un tercero llega escapado y neutralizado al HTML (SEC-06)", () => {
    const lead = buildLeadNewEmail({
      brand: EVIL,
      visitorName: EVIL,
      visitorEmail: null,
      visitorPhone: null,
      listingTitle: EVIL,
      message: `${EVIL}\nhttps://evil.example.com/robo`,
      theme: { ...ALFA, brandName: EVIL },
      panelUrl: PANEL,
    });
    const confirmation = buildVisitorConfirmationEmail({
      brand: EVIL,
      visitorName: EVIL,
      locale: "pt",
      theme: ALFA,
    });
    const invitation = buildInvitationEmail({
      name: EVIL,
      tenantName: EVIL,
      role: "agent",
      link: LINK,
      ttlMs: 60_000,
      theme: ALFA,
    });
    const billing = buildBillingEmail({
      template: "subscription_reactivated",
      legalName: EVIL,
      currentPeriodEnd: null,
      theme: ALFA,
    });
    for (const mail of [lead, confirmation, invitation, billing]) {
      expect(mail.html).not.toMatch(/<script/i);
      expect(mail.html).not.toMatch(/<img\b/i);
      expect(mail.html).not.toMatch(/<[^>]*\sonerror=/i);
      expect(mail.html).not.toContain("evil.example.com");
      expect(mail.subject).not.toMatch(/[<>]/);
    }
    // El aviso muestra el texto del visitante en la cita, sin enlaces.
    expect(lead.html).toContain("[enlace omitido]");
  });

  it("la confirmacion respeta el idioma del visitante en el documento", () => {
    expect(
      buildVisitorConfirmationEmail({ brand: "Alfa", visitorName: "Ana", locale: "pt" }).html,
    ).toContain('<html lang="pt"');
    expect(
      buildVisitorConfirmationEmail({ brand: "Alfa", visitorName: "Ana", locale: null }).html,
    ).toContain('<html lang="es"');
  });

  it("el aviso de lead sin panelUrl no lleva boton", () => {
    const mail = buildLeadNewEmail({
      brand: "Alfa",
      visitorName: "Juana",
      visitorEmail: null,
      visitorPhone: null,
      listingTitle: null,
      message: null,
      theme: ALFA,
    });
    expect(mail.html).not.toContain("<a ");
  });
});
