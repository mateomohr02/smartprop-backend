import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AllowlistEmailSender,
  currentEmailJob,
  FakeEmailSender,
} from "../../src/integrations/email/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import { clearOutbox, outboxRows } from "../../test-utils/outbox.js";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "../../test-utils/auth-harness.js";

/**
 * Modo de entrega `allowlist` (staging), de punta a punta: Postgres real con RLS, el runner del outbox de verdad y el
 * emisor que envuelve al real. Solo las direcciones de la lista salen; las demas se descartan (el job termina `done`, no se
 * reintenta) y el log lleva el id y el tipo del job pero ninguna direccion.
 */
describe("worker · modo de entrega allowlist", () => {
  let h: AuthHarness;
  const real = new FakeEmailSender();
  const logs: unknown[] = [];
  const logger = {
    info: (o: unknown) => logs.push(o),
    warn: (o: unknown) => logs.push(o),
    error: (o: unknown) => logs.push(o),
  };
  const ALLOWED = "persona.permitida@ejemplo.example.org";
  const OTHER = "inventada@otra-inmobiliaria.example.com";

  beforeAll(async () => {
    h = await startAuthHarness({ config: { forgotMinDurationMs: 0, forgotMaxDurationMs: 1 } });
  }, 240_000);
  beforeEach(async () => {
    await clearOutbox(h.migrator);
    await h.migrator.query(`DELETE FROM "PasswordResetToken"`);
  });
  afterEach(async () => {
    await h.reset();
    real.reset();
    logs.length = 0;
  });
  afterAll(async () => {
    await h?.close();
  });

  const run = () => {
    const registry = new HandlerRegistry();
    registerEmailHandlers(registry, {
      sequelize: h.sequelize,
      sender: new AllowlistEmailSender({
        real,
        allowed: [ALLOWED],
        onDropped: (count) => logger.info({ ...currentEmailJob(), dropped: count }),
      }),
      logger,
      maxAttempts: 5,
      fallbackFromAddress: "avisos@smartprop.example.com",
      confirmationPerTenantPerHour: 60,
      adminAlertRecipients: ["alertas@smartprop.example.com"],
      appBaseUrl: "https://app.example.com",
    });
    return createOutboxRunner({
      sequelize: h.sequelize,
      registry,
      logger,
      jitter: () => 0,
      config: { maxAttempts: 5, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    }).runOnce(h.clock, { tenantIds: [h.seed.a.id] });
  };

  const invite = async (email: string) => {
    const login = await request(h.app)
      .post("/api/v1/auth/login")
      .send(loginBody(h.passwords.ownerA));
    const token = parseSetCookies(login).sp_access!.value;
    const res = await request(h.app)
      .post("/api/v1/users")
      .set({ Authorization: `Bearer ${token}` })
      .send({ email, name: "Persona de Prueba", role: "agent" });
    expect(res.status).toBe(201);
  };

  it("la invitacion a una direccion permitida sale; la otra se descarta y ambos jobs terminan done", async () => {
    await invite(ALLOWED.toUpperCase()); // el email se normaliza: la lista compara sin mayusculas
    await invite(OTHER);
    await run();

    expect((await outboxRows(h.migrator)).map((j) => j.status)).toEqual(["done", "done"]);
    expect(real.sent.map((m) => m.to)).toEqual([[ALLOWED]]);
  });

  it("el descarte se registra con el id y el tipo del job, sin direcciones, y no queda nada en outbox ni ErrorLog", async () => {
    await invite(OTHER);
    await run();
    const [job] = await outboxRows(h.migrator);
    expect(real.attempts).toBe(0);
    expect(logs).toContainEqual({ jobId: job?.id, type: "email", dropped: 1 });
    const stored = JSON.stringify([
      logs,
      (await h.migrator.query(`SELECT * FROM "OutboxJob"`)).rows,
      (await h.migrator.query(`SELECT * FROM "ErrorLog"`)).rows,
    ]);
    expect(stored).not.toContain(OTHER);
    expect(stored).not.toContain(ALLOWED);
  });

  it("si el proveedor real falla, el job se reintenta y no se cuenta ningun descarte", async () => {
    await invite(ALLOWED);
    real.alwaysFail = true;
    await run();
    expect((await outboxRows(h.migrator))[0]?.status).not.toBe("done");
    expect(logs.some((l) => (l as { dropped?: number }).dropped !== undefined)).toBe(false);
  });
});
