import { describe, expect, it, vi } from "vitest";
import { FakeClock } from "../shared/clock/index.js";
import { HandlerRegistry, type JobContext } from "../shared/outbox/index.js";
import {
  AdminAlertPayloadError,
  createAdminAlertHandler,
  describeAdminAlert,
  registerProvisionalHandlers,
} from "./provisional-handlers.js";

const ID = "5a5a0000-0000-4000-8000-000000000001";
const TENANT = "7e7e0000-0000-4000-8000-0000000000aa";
const clock = new FakeClock("2026-11-12T12:00:00Z");
const NEIGHBORHOOD = { neighborhoodId: ID, event: "neighborhood.pending_review" };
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

describe("handler provisional de admin_alert", () => {
  it("valida, deja un warn con los ids (sin datos personales) y termina (el job queda done); NO envia nada", async () => {
    const logger = { warn: vi.fn() };
    const handler = createAdminAlertHandler(logger);
    await expect(handler(job(NEIGHBORHOOD))).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const [fields, message] = logger.warn.mock.calls[0]! as [Record<string, unknown>, string];
    expect(fields).toEqual({
      jobId: "job-1",
      type: "admin_alert",
      alert: "neighborhood.pending_review",
      neighborhoodId: ID,
      attempt: 1,
    });
    expect(message).toMatch(/M5/);
  });

  it("el aviso de 2FA (job global, sin tenant) termina bien y deja userId y kind en el log", async () => {
    const logger = { warn: vi.fn() };
    await expect(createAdminAlertHandler(logger)(job(LOCKED, null))).resolves.toBeUndefined();
    expect(logger.warn.mock.calls[0]![0]).toMatchObject({
      alert: "superadmin_2fa_locked",
      userId: ID,
      kind: "lock_first",
    });
  });

  it("un tenant que no corresponde, o un payload invalido, devuelven una promesa rechazada y no loguean", async () => {
    const logger = { warn: vi.fn() };
    const handler = createAdminAlertHandler(logger);
    await expect(handler(job(LOCKED, TENANT))).rejects.toBeInstanceOf(AdminAlertPayloadError);
    await expect(handler(job(NEIGHBORHOOD, null))).rejects.toBeInstanceOf(AdminAlertPayloadError);
    await expect(handler(job({ email: "persona@example.com" }))).rejects.toBeInstanceOf(
      AdminAlertPayloadError,
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("registerProvisionalHandlers registra admin_alert (y solo ese tipo)", () => {
    const registry = new HandlerRegistry();
    registerProvisionalHandlers(registry, { warn: vi.fn() });
    expect(registry.has("admin_alert")).toBe(true);
    expect(registry.has("email")).toBe(false);
    expect(() => registerProvisionalHandlers(registry, { warn: vi.fn() })).toThrow();
  });
});
