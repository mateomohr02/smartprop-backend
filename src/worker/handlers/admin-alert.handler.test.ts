import { describe, expect, it, vi } from "vitest";
import type { Sequelize } from "sequelize";
import { EmailSendError, FakeEmailSender } from "../../integrations/email/index.js";
import { FakeClock } from "../../shared/clock/index.js";
import { HandlerRegistry, type JobContext } from "../../shared/outbox/index.js";
import {
  AdminAlertPayloadError,
  createAdminAlertHandler,
  describeAdminAlert,
  recipientIdempotencyKey,
} from "./admin-alert.handler.js";
import { registerEmailHandlers } from "./index.js";

const ID = "5a5a0000-0000-4000-8000-000000000001";
const TENANT = "7e7e0000-0000-4000-8000-0000000000aa";
const clock = new FakeClock("2026-11-12T12:00:00Z");
const NEIGHBORHOOD = { neighborhoodId: ID, event: "neighborhood.pending_review" };
const EMAIL_FAILED = { leadId: ID, template: "lead_new", event: "email.delivery_failed" };
const LOCKED = { template: "superadmin_2fa_locked", userId: ID, kind: "lock_first" };

const job = (payload: Record<string, unknown>, tenantId: string | null = TENANT): JobContext => ({
  id: "job-1",
  type: "admin_alert",
  tenantId,
  payload,
  idempotencyKey: "k",
  attempt: 1,
  clock,
  signal: new AbortController().signal,
});

describe("describeAdminAlert", () => {
  it("reconoce el aviso de un barrio pendiente (M2-04) de un job de tenant", () => {
    expect(describeAdminAlert(NEIGHBORHOOD, TENANT)).toEqual({
      alert: "neighborhood.pending_review",
      ids: { neighborhoodId: ID },
    });
  });

  it("reconoce el aviso de bloqueo de 2FA del superadmin (D21.1) de un job global, con sus dos variantes", () => {
    for (const kind of ["lock_first", "lock_repeat"]) {
      expect(describeAdminAlert({ ...LOCKED, kind }, null)).toEqual({
        alert: "superadmin_2fa_locked",
        ids: { userId: ID, kind },
      });
    }
  });

  it("reconoce el aviso de email agotado (M5-03) de un job de tenant y lo rechaza sin tenant", () => {
    expect(describeAdminAlert(EMAIL_FAILED, TENANT)).toEqual({
      alert: "email.delivery_failed",
      ids: { leadId: ID, template: "lead_new" },
    });
    expect(() => describeAdminAlert(EMAIL_FAILED, null)).toThrow(/tenantId no nulo/);
  });

  it("reconoce el aviso de exportacion de datos (D25: solicitud y descarga) de un job de tenant, solo con el id del pedido", () => {
    for (const event of ["export.requested", "export.downloaded"]) {
      expect(describeAdminAlert({ exportId: ID, event }, TENANT)).toEqual({
        alert: event,
        ids: { exportId: ID },
      });
      expect(() => describeAdminAlert({ exportId: ID, event }, null)).toThrow(/tenantId no nulo/);
    }
    // Un campo de mas (por ejemplo un dato del tenant) o un evento desconocido se rechaza.
    expect(() =>
      describeAdminAlert({ exportId: ID, event: "export.requested", note: "x" }, TENANT),
    ).toThrow(AdminAlertPayloadError);
    expect(() => describeAdminAlert({ exportId: ID, event: "export.deleted" }, TENANT)).toThrow(
      AdminAlertPayloadError,
    );
  });

  it("cruza el payload con el tenant del job: el aviso de barrio sin tenant y el de 2FA con tenant fallan", () => {
    expect(() => describeAdminAlert(NEIGHBORHOOD, null)).toThrow(/tenantId no nulo/);
    expect(() => describeAdminAlert(LOCKED, TENANT)).toThrow(/tenantId nulo/);
  });

  it("rechaza un payload con datos personales por el nombre de la clave, sin repetir el valor", () => {
    let error: unknown;
    try {
      describeAdminAlert({ ...NEIGHBORHOOD, email: "persona@example.com" }, TENANT);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(AdminAlertPayloadError);
    expect((error as Error).message).not.toContain("persona@example.com");
    expect((error as Error).message).toContain("email");
  });

  it.each([
    ["vacio", {}],
    ["evento desconocido", { neighborhoodId: ID, event: "otra.cosa" }],
    ["id que no es UUID", { neighborhoodId: "no-es-uuid", event: "neighborhood.pending_review" }],
    ["clave de mas", { ...NEIGHBORHOOD, propertyId: ID }],
    ["variante de 2FA desconocida", { ...LOCKED, kind: "x" }],
    ["plantilla desconocida", { ...LOCKED, template: "otra" }],
    ["tenant en el payload", { ...NEIGHBORHOOD, tenantId: ID }],
  ])("rechaza un payload invalido: %s", (_label, payload) => {
    expect(() => describeAdminAlert(payload, TENANT)).toThrow(AdminAlertPayloadError);
  });
});

describe("handler de admin_alert", () => {
  const FROM = "avisos@smartprop.example.com";
  const TO = "alertas@smartprop.example.com";
  const make = (recipients: readonly string[] = [TO]) => {
    const sender = new FakeEmailSender();
    const logger = { info: vi.fn(), warn: vi.fn() };
    // Los avisos globales no abren ninguna transaccion: la base no se toca.
    const handler = createAdminAlertHandler({
      sequelize: {} as Sequelize,
      sender,
      logger,
      fromAddress: FROM,
      recipients,
    });
    return { sender, logger, handler };
  };

  it("el aviso de 2FA (job global) envia un email desde SmartProp al destinatario del entorno, solo con ids", async () => {
    const { sender, logger, handler } = make();
    await expect(handler(job(LOCKED, null))).resolves.toBeUndefined();
    expect(sender.sent).toHaveLength(1);
    const [mail] = sender.sent;
    expect(mail).toMatchObject({ to: [TO], from: { address: FROM, name: "SmartProp" } });
    expect(mail!.subject).toContain("2FA");
    expect(mail!.text).toContain(ID);
    expect(mail!.text).toContain("lock_first");
    expect(logger.info.mock.calls[0]![0]).toMatchObject({
      alert: "superadmin_2fa_locked",
      userId: ID,
      kind: "lock_first",
    });
    // Ni el log ni el mensaje llevan direcciones.
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(TO);
  });

  it("un reintento con la misma clave no duplica el envio (idempotencia por destinatario)", async () => {
    const { sender, handler } = make();
    await handler(job(LOCKED, null));
    await handler(job(LOCKED, null));
    expect(sender.attempts).toBe(2);
    expect(sender.sent).toHaveLength(1);
  });

  it("un mensaje por destinatario, con claves distintas y de <= 160 caracteres", async () => {
    const { sender, handler } = make([TO, "otro@smartprop.example.com"]);
    await handler(job(LOCKED, null));
    expect(sender.sent).toHaveLength(2);
    const keys = sender.sent.map((mail) => mail.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key.length).toBeLessThanOrEqual(160);
    expect(recipientIdempotencyKey("k", TO)).toBe(recipientIdempotencyKey("k", TO));
  });

  it("sin destinatarios (solo desarrollo): un warn y ningun envio", async () => {
    const { sender, logger, handler } = make([]);
    await expect(handler(job(LOCKED, null))).resolves.toBeUndefined();
    expect(sender.attempts).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("proveedor caido o rechazo: la promesa se rechaza con un error sin direcciones (el runner reintenta)", async () => {
    const { sender, handler } = make();
    sender.alwaysFail = true;
    const error = await handler(job(LOCKED, null)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmailSendError);
    expect((error as Error).message).not.toContain(TO);
    sender.alwaysFail = false;
    sender.alwaysReject = true;
    await expect(handler(job(LOCKED, null))).rejects.toMatchObject({ code: "rejected" });
  });

  it("un tenant que no corresponde, o un payload invalido, devuelven una promesa rechazada y no envian ni loguean", async () => {
    const { sender, logger, handler } = make();
    await expect(handler(job(LOCKED, TENANT))).rejects.toBeInstanceOf(AdminAlertPayloadError);
    await expect(handler(job(NEIGHBORHOOD, null))).rejects.toBeInstanceOf(AdminAlertPayloadError);
    await expect(handler(job({ email: "persona@example.com" }))).rejects.toBeInstanceOf(
      AdminAlertPayloadError,
    );
    expect(sender.attempts).toBe(0);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("registerEmailHandlers registra email y admin_alert (y solo esos tipos)", () => {
    const registry = new HandlerRegistry();
    const deps = {
      sequelize: {} as Sequelize,
      sender: new FakeEmailSender(),
      logger: { info: vi.fn(), warn: vi.fn() },
      maxAttempts: 5,
      fallbackFromAddress: FROM,
      confirmationPerTenantPerHour: 60,
      adminAlertRecipients: [TO],
      appBaseUrl: "https://app.example.com",
    };
    registerEmailHandlers(registry, deps);
    expect(registry.has("admin_alert")).toBe(true);
    expect(registry.has("email")).toBe(true);
    expect(registry.has("revalidate")).toBe(false);
    expect(() => registerEmailHandlers(registry, deps)).toThrow();
  });
});
