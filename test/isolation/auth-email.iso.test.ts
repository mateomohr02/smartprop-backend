import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";
import { clearOutbox, insertJob, outboxRows } from "../../test-utils/outbox.js";

/**
 * D29 · aislamiento de los emails de invitacion y recuperacion (SEC-09, SEC-12, SEC-14). Bloqueante.
 * El worker procesa un tenant por transaccion con el `app.tenant_id` del JOB: ni el payload ni un ID de otro tenant le
 * hacen emitir un token, enviar un email o tocar una fila ajena.
 */
describe("aislamiento de los emails de cuenta (D29)", () => {
  let h: AuthHarness;
  const sender = new FakeEmailSender();
  const logger = { info() {}, warn() {}, error() {} };

  beforeAll(async () => {
    h = await startAuthHarness();
  }, 240_000);
  afterAll(async () => {
    await h?.close();
  });

  const run = (tenant: "a" | "b") => {
    const registry = new HandlerRegistry();
    registerEmailHandlers(registry, {
      sequelize: h.sequelize,
      sender,
      logger,
      maxAttempts: 3,
      fallbackFromAddress: "avisos@smartprop.example.com",
      confirmationPerTenantPerHour: 60,
      adminAlertRecipients: [],
      appBaseUrl: "https://app.example.com",
    });
    return createOutboxRunner({
      sequelize: h.sequelize,
      registry,
      logger,
      jitter: () => 0,
      config: { maxAttempts: 3, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    }).runOnce(h.clock, { tenantIds: [h.seed[tenant].id] });
  };

  const snapshot = async (tenantId: string): Promise<string> =>
    JSON.stringify([
      (
        await h.migrator.query(`SELECT * FROM "PasswordResetToken" WHERE "tenantId" = $1`, [
          tenantId,
        ])
      ).rows,
      (await h.migrator.query(`SELECT * FROM "Invitation" WHERE "tenantId" = $1`, [tenantId])).rows,
      (
        await h.migrator.query(`SELECT * FROM "User" WHERE "tenantId" = $1 ORDER BY "id"`, [
          tenantId,
        ])
      ).rows,
    ]);

  it("SEC-12 · el job de A con IDs de B no emite token, no envia y B no cambia", async () => {
    await h.reset();
    await clearOutbox(h.migrator);
    sender.reset();
    const before = await snapshot(h.seed.b.id);
    await insertJob(h.migrator, {
      tenantId: h.seed.a.id,
      key: `${h.seed.a.id}:iso-reset`,
      nextRunAt: h.clock.now(),
      payload: { template: "password_reset", userId: h.seed.b.ownerId },
    });
    await insertJob(h.migrator, {
      tenantId: h.seed.a.id,
      key: `${h.seed.a.id}:iso-invitation`,
      nextRunAt: h.clock.now(),
      payload: { template: "user_invitation", invitationId: h.seed.b.invitationId },
    });
    await run("a");
    expect((await outboxRows(h.migrator)).map((job) => job.status)).toEqual(["done", "done"]);
    expect(sender.sent).toHaveLength(0);
    expect(await snapshot(h.seed.b.id)).toBe(before);
  });

  it("SEC-12 · los avisos (password_changed, ownership_transferred) de A con el userId de B no envian nada", async () => {
    await h.reset();
    await clearOutbox(h.migrator);
    sender.reset();
    for (const [key, payload] of [
      ["n1", { template: "password_changed", userId: h.seed.b.ownerId }],
      ["n2", { template: "ownership_transferred", kind: "new_owner", userId: h.seed.b.ownerId }],
    ] as const) {
      await insertJob(h.migrator, {
        tenantId: h.seed.a.id,
        key: `${h.seed.a.id}:iso-${key}`,
        nextRunAt: h.clock.now(),
        payload,
      });
    }
    await run("a");
    expect((await outboxRows(h.migrator)).map((job) => job.status)).toEqual(["done", "done"]);
    expect(sender.sent).toHaveLength(0);
  });

  it("SEC-09 · la pasada de A no reclama ni procesa los jobs de B; el token de B queda bajo B", async () => {
    await h.reset();
    await clearOutbox(h.migrator);
    sender.reset();
    await h.migrator.query(`DELETE FROM "PasswordResetToken"`);
    const beforeA = await snapshot(h.seed.a.id);
    await insertJob(h.migrator, {
      tenantId: h.seed.b.id,
      key: `${h.seed.b.id}:iso-b`,
      nextRunAt: h.clock.now(),
      payload: { template: "password_reset", userId: h.seed.b.ownerId },
    });
    await run("a");
    expect((await outboxRows(h.migrator))[0]).toMatchObject({ status: "pending", attempts: 0 });
    expect(sender.sent).toHaveLength(0);

    await run("b");
    expect(sender.sent.map((mail) => mail.to[0])).toEqual([h.seed.b.ownerEmail]);
    expect(await snapshot(h.seed.a.id)).toBe(beforeA);
    const tokens = (await h.migrator.query(`SELECT "tenantId" FROM "PasswordResetToken"`)).rows;
    expect(tokens).toEqual([{ tenantId: h.seed.b.id }]);
  });
});
