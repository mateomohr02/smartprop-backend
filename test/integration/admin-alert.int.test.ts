import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "../../test-utils/auth-harness.js";
import { insertJob, outboxRows } from "../../test-utils/outbox.js";
import { seedGeo } from "../../test-utils/seed-geo.js";

const ALERT_TO = "alertas@smartprop.example.com";
const FROM = "avisos@smartprop.example.com";

/**
 * Handler REAL de `admin_alert` (M5-03, cierra D21.1): el aviso de un barrio nuevo (M2-04), el de bloqueo de 2FA del
 * superadmin y el de revalidacion/email agotados salen por email al destinatario de `ADMIN_ALERT_EMAIL`, con el envio
 * FALSO (nunca Resend real). Postgres real, rol `app`, el runner de verdad con el registro que arma el worker.
 */
describe("worker · handler de admin_alert (outbox, runOnce)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness();
    await seedGeo(h.pg);
  }, 180_000);
  afterEach(async () => {
    await h.reset();
    sender.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  const sender = new FakeEmailSender();
  const logger = { info: vi.fn(), warn: vi.fn() };
  const runner = (maxAttempts = 5, recipients: readonly string[] = [ALERT_TO]) => {
    const registry = new HandlerRegistry();
    registerEmailHandlers(registry, {
      sequelize: h.sequelize,
      sender,
      logger,
      maxAttempts,
      fallbackFromAddress: FROM,
      confirmationPerTenantPerHour: 60,
      adminAlertRecipients: recipients,
      appBaseUrl: "https://app.example.com",
    });
    return createOutboxRunner({
      sequelize: h.sequelize,
      registry,
      jitter: () => 0,
      config: { maxAttempts, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    });
  };
  const adminAlerts = () =>
    outboxRows(h.migrator, `"type" = 'admin_alert' AND "idempotencyKey" NOT LIKE '%seed:null'`);

  it("el aviso del alta de un barrio (job del tenant creador, solo ids) se envia por email, termina done y es idempotente", async () => {
    const login = await request(h.app)
      .post("/api/v1/auth/login")
      .send(loginBody(h.passwords.ownerA));
    const access = parseSetCookies(login).sp_access!.value;
    const { rows } = await h.migrator.query<{ id: string }>(
      `SELECT l."id" FROM "Locality" l WHERE l."name" = 'Paraná' ORDER BY l."externalId" LIMIT 1`,
    );
    const create = await request(h.app)
      .post("/api/v1/catalog/neighborhoods")
      .set("Authorization", `Bearer ${access}`)
      .send({ localityId: rows[0]!.id, name: "Barrio Con Aviso" });
    expect(create.status).toBe(201);

    const [queued] = await adminAlerts();
    expect(queued).toMatchObject({ status: "pending", tenantId: h.seed.a.id });
    const payload = (
      await h.migrator.query(`SELECT "payload" FROM "OutboxJob" WHERE "id" = $1`, [queued!.id])
    ).rows[0]!.payload as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(["event", "neighborhoodId"]);

    const first = await runner().runOnce(h.clock);
    expect(first).toMatchObject({ claimed: 1, done: 1, failed: 0 });
    const [done] = await adminAlerts();
    expect(done).toMatchObject({ status: "done" });
    expect(done!.lastError).toBeNull();
    // Un solo email, desde el dominio de SmartProp, al destinatario del entorno; sin datos personales ni el nombre del barrio.
    expect(sender.sent).toHaveLength(1);
    const [email] = sender.sent;
    expect(email).toMatchObject({ to: [ALERT_TO], from: { address: FROM, name: "SmartProp" } });
    expect(email!.subject).toContain("barrio");
    expect(email!.text).toContain(String(payload.neighborhoodId));
    expect(email!.text).toContain(h.seed.a.slug);
    expect(email!.text + email!.subject).not.toMatch(/Barrio Con Aviso|@example\.com/);
    expect(JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls])).not.toMatch(
      /Barrio Con Aviso|@example\.com/,
    );

    // Idempotente: volver a correr no procesa nada mas ni reenvia.
    expect(await runner().runOnce(h.clock)).toMatchObject({ claimed: 0 });
    expect((await adminAlerts())[0]!.status).toBe("done");
    expect(sender.sent).toHaveLength(1);
  });

  it("el aviso global de bloqueo de 2FA (superadmin_2fa_locked, sin tenant) se envia por email y termina done (D21.1)", async () => {
    await insertJob(h.migrator, {
      tenantId: null,
      type: "admin_alert",
      key: "global:superadmin-2fa-locked:1",
      nextRunAt: h.clock.now(),
      payload: {
        template: "superadmin_2fa_locked",
        userId: h.seed.superadminId,
        kind: "lock_first",
      },
    });
    const summary = await runner().runOnce(h.clock);
    expect(summary).toMatchObject({ done: 1, failed: 0 });
    const [job] = await outboxRows(
      h.migrator,
      `"idempotencyKey" = 'global:superadmin-2fa-locked:1'`,
    );
    expect(job).toMatchObject({ status: "done", tenantId: null });
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]).toMatchObject({ to: [ALERT_TO], from: { address: FROM } });
    expect(sender.sent[0]!.subject).toContain("2FA");
    expect(sender.sent[0]!.text).toContain(h.seed.superadminId);
    expect(sender.sent[0]!.text).toContain("lock_first");
    // El aviso global no lleva ningun dato de un tenant.
    expect(sender.sent[0]!.text).not.toContain("Inmobiliaria:");
  });

  it("varios destinatarios: un mensaje a cada uno", async () => {
    await insertJob(h.migrator, {
      tenantId: null,
      type: "admin_alert",
      key: "global:multi:1",
      nextRunAt: h.clock.now(),
      payload: {
        template: "superadmin_2fa_locked",
        userId: h.seed.superadminId,
        kind: "lock_repeat",
      },
    });
    await runner(5, [ALERT_TO, "segundo@smartprop.example.com"]).runOnce(h.clock);
    expect(sender.sent.map((email) => email.to[0]).sort()).toEqual(
      [ALERT_TO, "segundo@smartprop.example.com"].sort(),
    );
  });

  it("sin ADMIN_ALERT_EMAIL (solo desarrollo) el job termina done con un warn y no envia nada", async () => {
    await insertJob(h.migrator, {
      tenantId: null,
      type: "admin_alert",
      key: "global:none:1",
      nextRunAt: h.clock.now(),
      payload: {
        template: "superadmin_2fa_locked",
        userId: h.seed.superadminId,
        kind: "lock_first",
      },
    });
    logger.warn.mockClear();
    const summary = await runner(5, []).runOnce(h.clock);
    expect(summary).toMatchObject({ done: 1, failed: 0 });
    expect(sender.sent).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("proveedor caido: el job se reintenta con backoff y, al agotarse, queda failed (visible en el backoffice) sin repetir datos", async () => {
    await insertJob(h.migrator, {
      tenantId: null,
      type: "admin_alert",
      key: "global:down:1",
      nextRunAt: h.clock.now(),
      payload: {
        template: "superadmin_2fa_locked",
        userId: h.seed.superadminId,
        kind: "lock_first",
      },
    });
    sender.alwaysFail = true;
    const first = await runner(2).runOnce(h.clock);
    expect(first).toMatchObject({ retried: 1, done: 0 });
    h.clock.advance(60_000);
    const second = await runner(2).runOnce(h.clock);
    expect(second).toMatchObject({ failed: 1, done: 0 });
    const [job] = await outboxRows(h.migrator, `"idempotencyKey" = 'global:down:1'`);
    expect(job).toMatchObject({ status: "failed", attempts: 2 });
    expect(job!.lastError).toContain("unavailable");
    expect(sender.sent).toHaveLength(0);
    sender.alwaysFail = false;
  });

  it("un payload con datos personales (email) se rechaza: el job NO se marca done y el error no repite el dato", async () => {
    const email = "persona-privada@example.com";
    await insertJob(h.migrator, {
      tenantId: h.seed.a.id,
      type: "admin_alert",
      key: "pii:1",
      nextRunAt: h.clock.now(),
      payload: {
        neighborhoodId: "5a5a0000-0000-4000-8000-000000000001",
        event: "neighborhood.pending_review",
        email,
      },
    });
    const summary = await runner(1).runOnce(h.clock);
    expect(summary).toMatchObject({ done: 0, failed: 1 });
    const [job] = await outboxRows(h.migrator, `"idempotencyKey" = 'pii:1'`);
    expect(job).toMatchObject({ status: "failed" });
    expect(job!.lastError).toContain("email");
    expect(job!.lastError).not.toContain(email);
    expect(JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls])).not.toContain(
      email,
    );
    expect(sender.sent).toHaveLength(0);
  });

  it("el payload se cruza con el tenant del job: aviso de barrio sin tenant y aviso de 2FA con tenant fallan", async () => {
    await insertJob(h.migrator, {
      tenantId: null,
      type: "admin_alert",
      key: "cross:1",
      nextRunAt: h.clock.now(),
      payload: {
        neighborhoodId: "5a5a0000-0000-4000-8000-000000000001",
        event: "neighborhood.pending_review",
      },
    });
    await insertJob(h.migrator, {
      tenantId: h.seed.a.id,
      type: "admin_alert",
      key: "cross:2",
      nextRunAt: h.clock.now(),
      payload: {
        template: "superadmin_2fa_locked",
        userId: h.seed.superadminId,
        kind: "lock_repeat",
      },
    });
    const summary = await runner(1).runOnce(h.clock);
    expect(summary).toMatchObject({ done: 0, failed: 2 });
    for (const key of ["cross:1", "cross:2"]) {
      const [job] = await outboxRows(h.migrator, `"idempotencyKey" LIKE '%${key}'`);
      expect(job).toMatchObject({ status: "failed" });
    }
    expect(sender.sent).toHaveLength(0);
  });
});
