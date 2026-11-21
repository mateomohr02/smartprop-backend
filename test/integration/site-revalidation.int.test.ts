import { randomBytes } from "node:crypto";
import { buildSiteRevalidationTags } from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { FakeSiteRevalidator } from "../../src/integrations/revalidate/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import { createRevalidateHandler } from "../../src/worker/handlers/revalidate.handler.js";
import { startAdminWorld, type AdminWorld } from "../../test-utils/admin-world.js";
import { outboxRows } from "../../test-utils/outbox.js";

/**
 * L07 · invalidacion de la cache del sitio al publicar o revertir (M9-02): el backoffice encola `revalidate` con la
 * etiqueta del evento; el worker (runner real, sitio FALSO) llama al sitio del tenant con los tags `tenant:<id>:*`
 * (`buildSiteRevalidationTags`), con reintentos y un aviso al superadmin tras agotar los intentos. Postgres real con RLS.
 */
describe("worker · revalidacion del sitio al publicar (L07, M9-02)", () => {
  let w: AdminWorld;
  let a: string;
  let b: string;
  const site = new FakeSiteRevalidator();
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const SECRET_A = randomBytes(12).toString("hex");

  beforeAll(async () => {
    w = await startAdminWorld();
  }, 240_000);
  beforeEach(async () => {
    await w.signInRoot();
    a = w.h.seed.a.id;
    b = w.h.seed.b.id;
    w.billing.setPlan(a, "premium", ["i18n"]);
    await w.q(`DELETE FROM "OutboxJob"`);
    await w.q(
      `UPDATE "Tenant" SET "domain" = 'inmo-a.example.com', "revalidateSecretEnc" = $2 WHERE "id" = $1`,
      [a, w.h.cipher.encrypt(SECRET_A, a)],
    );
  });
  afterEach(async () => {
    site.reset();
    await w.reset();
  });
  afterAll(async () => {
    await w?.close();
  });

  const runner = (maxAttempts = 3) => {
    const registry = new HandlerRegistry();
    registry.register(
      "revalidate",
      createRevalidateHandler({
        sequelize: w.h.sequelize,
        revalidator: site,
        cipher: w.h.cipher,
        logger,
        maxAttempts,
      }),
    );
    registerEmailHandlers(registry, {
      sequelize: w.h.sequelize,
      sender: new FakeEmailSender(),
      logger,
      maxAttempts,
      fallbackFromAddress: "avisos@smartprop.example.com",
      confirmationPerTenantPerHour: 60,
      adminAlertRecipients: ["alertas@smartprop.example.com"],
      appBaseUrl: "https://app.example.com",
    });
    return createOutboxRunner({
      sequelize: w.h.sequelize,
      registry,
      jitter: () => 0,
      config: { maxAttempts, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    });
  };

  async function publishDraft(): Promise<void> {
    const draft = await request(w.app)
      .get(`/api/v1/admin/tenants/${a}/site/draft`)
      .set(w.as(w.root));
    const config = { ...draft.body.data.config, brand: { name: "Nombre nuevo del sitio" } };
    const saved = await request(w.app)
      .patch(`/api/v1/admin/tenants/${a}/site/draft`)
      .set(w.as(w.root))
      .send({ config, expectedUpdatedAt: draft.body.data.updatedAt });
    expect(saved.status).toBe(200);
    const res = await request(w.app)
      .post(`/api/v1/admin/tenants/${a}/site/publish`)
      .set(w.as(w.root))
      .send({});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  it("publicar encola un job y el worker invalida los tags del sitio del tenant con su dominio y secreto (B no se toca)", async () => {
    await publishDraft();
    const jobs = await outboxRows(w.h.migrator, `"type" = 'revalidate'`);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ tenantId: a, status: "pending" });

    const summary = await runner().runOnce(w.h.clock, { tenantIds: [a, b] });
    expect(summary).toMatchObject({ claimed: 1, done: 1, failed: 0 });
    expect(site.calls).toEqual([
      {
        host: "inmo-a.example.com",
        secret: SECRET_A,
        tags: buildSiteRevalidationTags(a),
        idempotencyKey: jobs[0]!.idempotencyKey,
      },
    ]);
    expect(JSON.stringify(site.calls)).not.toContain(b);
    // Idempotente: otra pasada no llama de nuevo.
    expect(await runner().runOnce(w.h.clock, { tenantIds: [a, b] })).toMatchObject({ claimed: 0 });
    expect(site.calls).toHaveLength(1);
  });

  it("sin dominio no hay sitio que invalidar: el job termina done sin llamar", async () => {
    await w.q(`UPDATE "Tenant" SET "domain" = NULL WHERE "id" = $1`, [a]);
    await publishDraft();
    expect(await runner().runOnce(w.h.clock, { tenantIds: [a] })).toMatchObject({ done: 1 });
    expect(site.calls).toHaveLength(0);
  });

  it("el sitio no responde: reintenta con backoff; agotados los intentos queda failed y avisa al superadmin sin datos del sitio", async () => {
    await publishDraft();
    site.alwaysFail = true;
    const run = runner(2);
    expect(await run.runOnce(w.h.clock, { tenantIds: [a] })).toMatchObject({ retried: 1 });
    expect(await outboxRows(w.h.migrator, `"type" = 'admin_alert'`)).toHaveLength(0);
    w.h.clock.advance(60_000);
    expect(await run.runOnce(w.h.clock, { tenantIds: [a] })).toMatchObject({ failed: 1 });
    const alerts = await outboxRows(w.h.migrator, `"type" = 'admin_alert'`);
    expect(alerts).toHaveLength(1);
    const { rows } = await w.h.migrator.query(`SELECT "payload" FROM "OutboxJob" WHERE "id" = $1`, [
      alerts[0]!.id,
    ]);
    expect(rows[0].payload).toEqual({ event: "revalidation.failed" });
    // El job fallido es visible para el backoffice (salud del tenant).
    const health = await request(w.app).get(`/api/v1/admin/tenants/${a}/health`).set(w.as(w.root));
    expect(health.body.data.failedJobs).toBeGreaterThanOrEqual(1);
    expect(health.body.data.signals).toContain("failed_jobs");
  });

  it("un job con una etiqueta de sitio desconocida es un error del job (reintenta) y no invalida nada", async () => {
    await w.h.migrator.query(
      `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey","payload","nextRunAt") VALUES ($1,'revalidate','k-bad',$2::jsonb,'2020-01-01T00:00:00Z')`,
      [a, JSON.stringify({ event: "site.inventado" })],
    );
    expect(await runner().runOnce(w.h.clock, { tenantIds: [a] })).toMatchObject({ claimed: 1 });
    expect(site.calls).toHaveLength(0);
  });
});
