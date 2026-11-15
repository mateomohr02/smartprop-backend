import {
  BILLING_EMAIL_TEMPLATES,
  TENANT_STATUSES,
  type BillingEmailTemplate,
} from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { buildBillingEmail, formatDay, isNoticeCurrent } from "./billing-email-content.js";

const input = (template: BillingEmailTemplate, extra: { legalName?: string | null } = {}) => ({
  template,
  legalName: extra.legalName === undefined ? "Inmobiliaria Ejemplo" : extra.legalName,
  currentPeriodEnd: "2026-11-20",
});

describe("avisos de facturacion (texto plano, espanol)", () => {
  it("formatea el dia dd/mm/aaaa", () => {
    expect(formatDay("2026-11-05")).toBe("05/11/2026");
  });

  it.each(BILLING_EMAIL_TEMPLATES)(
    "%s: asunto fijo, cuerpo en espanol, sin HTML ni enlaces ni montos",
    (template) => {
      const mail = buildBillingEmail(input(template));
      expect(mail.subject.length).toBeGreaterThan(10);
      expect(mail.text).toContain("Hola, equipo de Inmobiliaria Ejemplo:");
      expect(mail.text).toContain("Equipo de SmartProp");
      expect(mail.text).not.toMatch(/<[a-z/]|https?:\/\/|www\.|\$\s?\d|\bARS\b/i);
      // El asunto no depende de nada que escriba un usuario.
      expect(buildBillingEmail(input(template, { legalName: "Otra SA" })).subject).toBe(
        mail.subject,
      );
    },
  );

  it("cada plazo sale de overdueSchedule: dia 0 = 21/11 -> 28/11, 06/12, 21/12 y 20/05/2027", () => {
    expect(buildBillingEmail(input("subscription_past_due")).text).toContain("28/11/2026");
    expect(buildBillingEmail(input("subscription_panel_blocked")).text).toContain("06/12/2026");
    expect(buildBillingEmail(input("subscription_site_suspended")).text).toContain("21/12/2026");
    expect(buildBillingEmail(input("subscription_canceled")).text).toContain("20/05/2027");
  });

  it("sin periodo (sin suscripcion) no inventa fechas", () => {
    const mail = buildBillingEmail({
      template: "subscription_past_due",
      legalName: null,
      currentPeriodEnd: null,
    });
    expect(mail.text).toContain("Hola:");
    expect(mail.text).toContain("la fecha indicada en el panel");
    expect(mail.text).not.toMatch(/\d{2}\/\d{2}\/\d{4}/);
  });

  it("el nombre se neutraliza: sin marcado, sin enlaces, sin saltos de linea ni caracteres de control", () => {
    const evil =
      "<img src=x onerror=1> https://evil.test/pagar\r\nBcc: x@example.com" +
      String.fromCharCode(0x202e);
    const mail = buildBillingEmail(input("subscription_reactivated", { legalName: evil }));
    const first = mail.text.split("\n")[0]!;
    expect(first).not.toMatch(/<|>|https?:|\r/);
    expect(first.includes(String.fromCharCode(0x202e))).toBe(false);
    expect(mail.subject).not.toMatch(/img|evil|Bcc/);
    expect(mail.text.split("\n").some((line) => line.startsWith("Bcc:"))).toBe(false);
  });

  it("un nombre larguisimo se acota", () => {
    const mail = buildBillingEmail(
      input("subscription_reactivated", { legalName: "A".repeat(5000) }),
    );
    expect(mail.text.length).toBeLessThan(2000);
  });
});

describe("isNoticeCurrent: no avisa de algo que ya se resolvio", () => {
  it("tabla por plantilla y estado", () => {
    const sends = (template: BillingEmailTemplate) =>
      TENANT_STATUSES.filter((status) => isNoticeCurrent(template, status));
    expect(sends("subscription_past_due")).toEqual([
      "past_due",
      "blocked",
      "site_suspended",
      "canceled",
      "purged",
    ]);
    expect(sends("subscription_panel_blocked")).toEqual(["blocked", "site_suspended", "canceled"]);
    expect(sends("subscription_site_suspended")).toEqual(["site_suspended", "canceled"]);
    expect(sends("subscription_canceled")).toEqual(["canceled", "purged"]);
    expect(sends("subscription_reactivated")).toEqual(["active"]);
    expect(sends("export_ready")).toEqual([...TENANT_STATUSES]);
  });
});
