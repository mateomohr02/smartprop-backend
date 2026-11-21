import { describe, expect, it } from "vitest";
import {
  ACCEPT_INVITATION_PATH,
  buildAuthLink,
  buildInvitationEmail,
  buildPasswordResetEmail,
  minutesOf,
  RESET_PASSWORD_PATH,
} from "./auth-email-content.js";
import { AuthEmailPayloadSchema } from "./auth-email.handler.js";

const ID = "11111111-1111-4111-8111-111111111111";

describe("emails de cuenta (D29) · contenido", () => {
  it("el enlace apunta a las pantallas de apps/smartprop con el parametro `token` y la base de la configuracion", () => {
    expect(buildAuthLink("https://smartbusiness.ar", RESET_PASSWORD_PATH, "abc_-9")).toBe(
      "https://smartbusiness.ar/smartprop/restablecer?token=abc_-9",
    );
    expect(buildAuthLink("http://localhost:3001/", ACCEPT_INVITATION_PATH, "t")).toBe(
      "http://localhost:3001/smartprop/invitacion?token=t",
    );
  });

  it("recuperacion: texto en espanol, vigencia y enlace; el asunto no lleva datos de terceros", () => {
    const mail = buildPasswordResetEmail({
      name: "Ana Pérez",
      tenantName: "Inmobiliaria Alfa",
      link: "https://x.example.com/smartprop/restablecer?token=T",
      ttlMs: 30 * 60_000,
    });
    expect(mail.subject).toBe("Restablecé tu contraseña de SmartProp");
    expect(mail.text).toContain("Hola, Ana Pérez:");
    expect(mail.text).toContain("(Inmobiliaria Alfa)");
    expect(mail.text).toContain("Vale 30 minutos");
    expect(mail.text).toContain("restablecer?token=T");
  });

  it("invitacion: nombre de la inmobiliaria y rol en espanol; el asunto es fijo", () => {
    const mail = buildInvitationEmail({
      name: "Nora",
      tenantName: "Inmobiliaria Alfa",
      role: "admin",
      link: "https://x.example.com/smartprop/invitacion?token=T",
      ttlMs: 30 * 60_000,
    });
    expect(mail.subject).toBe("Te invitaron a SmartProp");
    expect(mail.text).toContain("equipo de Inmobiliaria Alfa");
    expect(mail.text).toContain("rol de administrador");
    expect(mail.text).toContain("invitacion?token=T");
  });

  it("sanea el nombre y la inmobiliaria: sin enlaces ni angulos, un solo enlace en el mensaje", () => {
    const mail = buildInvitationEmail({
      name: "<b>Eve</b> https://malo.example.net",
      tenantName: "www.phishing.example.org Alfa",
      role: "desconocido",
      link: "https://x.example.com/smartprop/invitacion?token=T",
      ttlMs: 30 * 60_000,
    });
    expect(mail.text).not.toContain("malo.example.net");
    expect(mail.text).not.toContain("phishing.example.org");
    expect(mail.text).not.toContain("<b>");
    expect(mail.text.match(/https?:\/\//g)).toHaveLength(1);
    expect(mail.text).not.toContain("con el rol de");
  });

  it("minutesOf redondea y nunca baja de 1", () => {
    expect(minutesOf(30 * 60_000)).toBe(30);
    expect(minutesOf(10)).toBe(1);
  });

  it("el payload es estricto y solo lleva IDs", () => {
    expect(
      AuthEmailPayloadSchema.safeParse({ template: "password_reset", userId: ID }).success,
    ).toBe(true);
    expect(
      AuthEmailPayloadSchema.safeParse({ template: "user_invitation", invitationId: ID }).success,
    ).toBe(true);
    for (const bad of [
      { template: "password_reset", userId: "no-uuid" },
      { template: "password_reset", userId: ID, email: "a@example.com" },
      { template: "password_reset", invitationId: ID },
      { template: "user_invitation", invitationId: ID, token: "x" },
      { template: "password_changed", userId: ID },
    ]) {
      expect(AuthEmailPayloadSchema.safeParse(bad).success).toBe(false);
    }
  });
});
