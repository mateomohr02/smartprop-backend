import { describe, expect, it, vi } from "vitest";
import { FakeClock } from "../shared/clock/index.js";
import { HandlerRegistry, type JobContext } from "../shared/outbox/index.js";
import {
  AdminAlertPayloadError,
  classifyAdminAlert,
  createAdminAlertHandler,
  registerProvisionalHandlers,
} from "./provisional-handlers.js";

const ID = "5a5a0000-0000-4000-8000-000000000001";
const clock = new FakeClock("2026-11-12T12:00:00Z");

const job = (payload: Record<string, unknown>, tenantId: string | null = ID): JobContext => ({
  id: "job-1",
  type: "admin_alert",
  tenantId,
  payload,
  idempotencyKey: "k",
  attempt: 1,
  clock,
  signal: new AbortController().signal,
});

describe("classifyAdminAlert", () => {
  it("reconoce el aviso de un barrio pendiente (M2-04)", () => {
    expect(classifyAdminAlert({ neighborhoodId: ID, event: "neighborhood.pending_review" })).toBe(
      "neighborhood.pending_review",
    );
  });

  it("reconoce el aviso de bloqueo de 2FA del superadmin (D21.1), con sus dos variantes", () => {
    for (const kind of ["lock_first", "lock_repeat"]) {
      expect(classifyAdminAlert({ template: "superadmin_2fa_locked", userId: ID, kind })).toBe(
        "superadmin_2fa_locked",
      );
    }
  });

  it("rechaza un payload con datos personales por el nombre de la clave, sin repetir el valor", () => {
    let error: unknown;
    try {
      classifyAdminAlert({
        neighborhoodId: ID,
        event: "neighborhood.pending_review",
        email: "persona@example.com",
      });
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
    ["clave de mas", { neighborhoodId: ID, event: "neighborhood.pending_review", propertyId: ID }],
    ["variante de 2FA desconocida", { template: "superadmin_2fa_locked", userId: ID, kind: "x" }],
    ["plantilla desconocida", { template: "otra", userId: ID, kind: "lock_first" }],
    [
      "tenant en el payload",
      { neighborhoodId: ID, event: "neighborhood.pending_review", tenantId: ID },
    ],
  ])("rechaza un payload invalido: %s", (_label, payload) => {
    expect(() => classifyAdminAlert(payload)).toThrow(AdminAlertPayloadError);
  });
});

describe("handler provisional de admin_alert", () => {
  it("valida, deja un log sin datos personales y termina (el job queda done); NO envia nada", async () => {
    const logger = { info: vi.fn() };
    const handler = createAdminAlertHandler(logger);
    await expect(
      handler(job({ neighborhoodId: ID, event: "neighborhood.pending_review" })),
    ).resolves.toBeUndefined();
    expect(logger.info).toHaveBeenCalledTimes(1);
    const [fields, message] = logger.info.mock.calls[0]! as [Record<string, unknown>, string];
    expect(fields).toEqual({
      jobId: "job-1",
      type: "admin_alert",
      alert: "neighborhood.pending_review",
      attempt: 1,
    });
    expect(message).toMatch(/M5/);
  });

  it("el aviso de 2FA (job global, sin tenant) tambien termina bien", async () => {
    const handler = createAdminAlertHandler({ info: vi.fn() });
    await expect(
      handler(job({ template: "superadmin_2fa_locked", userId: ID, kind: "lock_first" }, null)),
    ).resolves.toBeUndefined();
  });

  it("un payload invalido devuelve una promesa rechazada (nunca una excepcion sincrona) y no loguea", async () => {
    const logger = { info: vi.fn() };
    const handler = createAdminAlertHandler(logger);
    const pending = handler(job({ email: "persona@example.com" }));
    await expect(pending).rejects.toBeInstanceOf(AdminAlertPayloadError);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("registerProvisionalHandlers registra admin_alert (y solo ese tipo)", () => {
    const registry = new HandlerRegistry();
    registerProvisionalHandlers(registry, { info: vi.fn() });
    expect(registry.has("admin_alert")).toBe(true);
    expect(registry.has("email")).toBe(false);
    expect(() => registerProvisionalHandlers(registry, { info: vi.fn() })).toThrow();
  });
});
