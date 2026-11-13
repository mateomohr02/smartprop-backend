import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerProvisionalHandlers } from "../../src/worker/provisional-handlers.js";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "../../test-utils/auth-harness.js";
import { insertJob, outboxRows } from "../../test-utils/outbox.js";
import { seedGeo } from "../../test-utils/seed-geo.js";

/**
 * Handler PROVISIONAL de `admin_alert` (M2-05, hasta el email de M5): sin el, el aviso de un barrio nuevo
 * (M2-04) y el de bloqueo de 2FA del superadmin (D21.1) terminarian `failed` tras los reintentos. Postgres
 * real, rol `app`, el runner de verdad con el registro que arma el worker.
 */
describe("worker · handler provisional de admin_alert (outbox, runOnce)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness();
    await seedGeo(h.pg);
  }, 180_000);
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  const logger = { warn: vi.fn() };
  const runner = (maxAttempts = 5) => {
    const registry = new HandlerRegistry();
    registerProvisionalHandlers(registry, logger);
    return createOutboxRunner({ sequelize: h.sequelize, registry, config: { maxAttempts } });
  };
  const adminAlerts = () =>
    outboxRows(h.migrator, `"type" = 'admin_alert' AND "idempotencyKey" NOT LIKE '%seed:null'`);

  it("el aviso del alta de un barrio (job del tenant creador, solo ids) termina done y es idempotente", async () => {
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

    logger.warn.mockClear();
    const first = await runner().runOnce(h.clock);
    expect(first).toMatchObject({ claimed: 1, done: 1, failed: 0 });
    const [done] = await adminAlerts();
    expect(done).toMatchObject({ status: "done" });
    expect(done!.lastError).toBeNull();
    // Un log por job, sin datos personales (ni el nombre del barrio, ni emails).
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/Barrio Con Aviso|@example\.com/);

    // Idempotente: volver a correr no procesa nada mas.
    expect(await runner().runOnce(h.clock)).toMatchObject({ claimed: 0 });
    expect((await adminAlerts())[0]!.status).toBe("done");
  });

  it("el aviso global de bloqueo de 2FA (superadmin_2fa_locked, sin tenant) tambien termina done", async () => {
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
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(email);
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
  });

  it("el aviso de 2FA deja un warn con userId y kind (sin ese rastro el bloqueo se perderia hasta M5)", async () => {
    await insertJob(h.migrator, {
      tenantId: null,
      type: "admin_alert",
      key: "warn:1",
      nextRunAt: h.clock.now(),
      payload: {
        template: "superadmin_2fa_locked",
        userId: h.seed.superadminId,
        kind: "lock_first",
      },
    });
    logger.warn.mockClear();
    await runner().runOnce(h.clock);
    expect(logger.warn.mock.calls[0]![0]).toMatchObject({
      alert: "superadmin_2fa_locked",
      userId: h.seed.superadminId,
      kind: "lock_first",
    });
  });
});
