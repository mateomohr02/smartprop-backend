import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { FakeSiteRevalidator } from "../../src/integrations/revalidate/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import { createRevalidateHandler } from "../../src/worker/handlers/revalidate.handler.js";
import { startBlogWorld, type BlogWorld } from "../../test-utils/blog-world.js";
import { outboxRows } from "../../test-utils/outbox.js";

/**
 * L08 para el BLOG (M7-02): cada cambio de una nota publica o que estuvo publica encola, en la misma transaccion, un job
 * `revalidate` con SOLO ids (`{ postId, event }`); el handler del worker (mismo tipo de job que el de inmuebles) llama al
 * sitio del tenant con los tags `tenant:<id>:posts`, `tenant:<id>:sitemap` y `post:<id>`, con reintentos, consolidacion y
 * aviso al backoffice. Postgres real con RLS, el runner real y el sitio FALSO.
 */
describe("worker · revalidacion de notas del blog (L08, M7-02)", () => {
  let bw: BlogWorld;
  const site = new FakeSiteRevalidator();
  const sender = new FakeEmailSender();
  const logs: unknown[] = [];
  const logger = {
    info: (o: unknown) => logs.push(o),
    warn: (o: unknown) => logs.push(o),
    error: (o: unknown) => logs.push(o),
  };
  const SECRET_A = randomBytes(12).toString("hex");
  const SECRET_B = randomBytes(12).toString("hex");

  beforeAll(async () => {
    bw = await startBlogWorld();
  }, 240_000);
  afterEach(async () => {
    site.reset();
    logs.length = 0;
    await bw.reset();
  });
  afterAll(async () => {
    await bw?.close();
  });

  async function setTenantSite(tenantId: string, domain: string | null, secret: string | null) {
    await bw.h.migrator.query("BEGIN");
    try {
      await bw.h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await bw.h.migrator.query(
        `UPDATE "Tenant" SET "domain" = $2, "revalidateSecretEnc" = $3 WHERE "id" = $1`,
        [tenantId, domain, secret === null ? null : bw.h.cipher.encrypt(secret, tenantId)],
      );
      await bw.h.migrator.query("COMMIT");
    } catch (error) {
      await bw.h.migrator.query("ROLLBACK");
      throw error;
    }
  }

  /** Cola vacia y sitio configurado para A y para B (los jobs de ejemplo del harness no cuentan). */
  async function setup(): Promise<void> {
    await bw.h.migrator.query(`DELETE FROM "OutboxJob"`);
    await setTenantSite(bw.tenantId.a, "inmo-a.example.com", SECRET_A);
    await setTenantSite(bw.tenantId.b, "inmo-b.example.com", SECRET_B);
  }

  const runner = (maxAttempts = 5) => {
    const registry = new HandlerRegistry();
    registry.register(
      "revalidate",
      createRevalidateHandler({
        sequelize: bw.h.sequelize,
        revalidator: site,
        cipher: bw.h.cipher,
        logger,
        maxAttempts,
      }),
    );
    registerEmailHandlers(registry, {
      sequelize: bw.h.sequelize,
      sender,
      logger,
      maxAttempts,
      fallbackFromAddress: "avisos@smartprop.example.com",
      confirmationPerTenantPerHour: 60,
      adminAlertRecipients: ["alertas@smartprop.example.com"],
      appBaseUrl: "https://app.example.com",
    });
    return createOutboxRunner({
      sequelize: bw.h.sequelize,
      registry,
      jitter: () => 0,
      config: { maxAttempts, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    });
  };
  const jobs = (tenant: "a" | "b") =>
    outboxRows(bw.h.migrator, `"type" = 'revalidate' AND "tenantId" = '${bw.tenantId[tenant]}'`);
  const runA = (run = runner()) => run.runOnce(bw.h.clock, { tenantIds: [bw.tenantId.a] });
  const edit = (id: string, excerpt: string) =>
    bw.put("ownerA", `/api/v1/posts/${id}`, { translations: [bw.translation({ excerpt })] });

  it("rama feliz: llama al sitio de A con SU secreto y los tags de la nota; el job queda done y B no se toca", async () => {
    await setup();
    const post = await bw.publishPost("ownerA");
    const ofB = await bw.publishPost("ownerB");
    bw.h.clock.advance(1_000);
    const [job] = await jobs("a");
    const beforeB = await jobs("b");

    expect(await runA()).toMatchObject({ claimed: 1, done: 1, failed: 0 });
    expect(site.calls).toHaveLength(1);
    expect(site.calls[0]).toMatchObject({
      host: "inmo-a.example.com",
      secret: SECRET_A,
      idempotencyKey: job!.idempotencyKey,
    });
    expect(site.calls[0]!.tags).toEqual([
      `tenant:${bw.tenantId.a}:posts`,
      `tenant:${bw.tenantId.a}:sitemap`,
      `post:${post.id}`,
    ]);
    expect(JSON.stringify(site.calls)).not.toContain(bw.tenantId.b);
    expect(JSON.stringify(site.calls)).not.toContain(ofB.id);
    expect((await jobs("a"))[0]!.status).toBe("done");
    expect(await jobs("b")).toEqual(beforeB);
    expect(beforeB[0]!.status).toBe("pending");
  });

  it("archivar tambien revalida (la nota sale del sitio): mismos tags, un job post.archived", async () => {
    await setup();
    const post = await bw.publishPost("ownerA");
    bw.h.clock.advance(1_000);
    await runA();
    site.reset();
    expect(
      (await bw.post("ownerA", `/api/v1/posts/${post.id}/transition`, { to: "archived" })).status,
    ).toBe(200);
    bw.h.clock.advance(1_000);
    expect(await runA()).toMatchObject({ done: 1 });
    expect(site.calls).toHaveLength(1);
    expect(site.calls[0]!.tags).toContain(`post:${post.id}`);
  });

  it("sin dominio (el sitio aun no esta en produccion) no hay nada que invalidar: done sin llamar", async () => {
    await setup();
    await setTenantSite(bw.tenantId.a, null, null);
    await bw.publishPost("ownerA");
    bw.h.clock.advance(1_000);
    expect(await runA()).toMatchObject({ done: 1 });
    expect(site.calls).toHaveLength(0);
  });

  it("consolidacion: varios cambios de la misma nota se resuelven con UNA llamada; otra nota no se consolida con ella", async () => {
    await setup();
    const post = await bw.publishPost("ownerA");
    expect((await edit(post.id, "Primer cambio del resumen")).status).toBe(200);
    expect((await edit(post.id, "Segundo cambio del resumen")).status).toBe(200);
    const other = await bw.publishPost("ownerA", {
      translations: [bw.translation({ title: "Otra nota distinta del blog" })],
    });
    expect((await jobs("a")).length).toBe(4);
    bw.h.clock.advance(1_000);

    expect(await runA()).toMatchObject({ failed: 0 });
    expect(
      await outboxRows(bw.h.migrator, `"type" = 'revalidate' AND "status" = 'pending'`),
    ).toHaveLength(0);
    // Una llamada por nota (2), no una por job (4).
    expect(site.calls).toHaveLength(2);
    expect(site.calls.map((c) => c.tags.find((t) => t.startsWith("post:"))).sort()).toEqual(
      [`post:${post.id}`, `post:${other.id}`].sort(),
    );
  });

  it("si la llamada falla, los jobs repetidos NO se consolidan (ninguno se pierde) y al volver el sitio se resuelven juntos", async () => {
    await setup();
    const post = await bw.publishPost("ownerA");
    expect((await edit(post.id, "Cambio despues de publicar")).status).toBe(200);
    bw.h.clock.advance(1_000);
    site.alwaysFail = true;
    const run = runner();
    await runA(run);
    expect((await jobs("a")).map((j) => j.status)).toEqual(["pending", "pending"]);
    site.alwaysFail = false;
    site.calls.length = 0;
    bw.h.clock.advance(3_600_000);
    await runA(run);
    expect(site.calls).toHaveLength(1);
    expect((await jobs("a")).map((j) => j.status)).toEqual(["done", "done"]);
  });

  it("el sitio no responde: reintento con backoff creciente; tras N fallos queda failed y se encola UN admin_alert con solo el id de la nota", async () => {
    await setup();
    const post = await bw.publishPost("ownerA");
    bw.h.clock.advance(1_000);
    site.alwaysFail = true;
    const run = runner(2);
    await runA(run);
    expect(await outboxRows(bw.h.migrator, `"type" = 'admin_alert'`)).toHaveLength(0);
    bw.h.clock.advance(60_000);
    expect(await runA(run)).toMatchObject({ failed: 1 });
    expect((await jobs("a"))[0]).toMatchObject({ status: "failed", attempts: 2 });
    const alerts = await outboxRows(bw.h.migrator, `"type" = 'admin_alert'`);
    expect(alerts).toHaveLength(1);
    // El aviso lo procesa el handler REAL de admin_alert en la misma pasada (acepta `postId`) y no falla.
    expect(alerts[0]).toMatchObject({ tenantId: bw.tenantId.a, status: "done", lastError: null });
    const { rows } = await bw.h.migrator.query(
      `SELECT "payload" FROM "OutboxJob" WHERE "id" = $1`,
      [alerts[0]!.id],
    );
    expect(rows[0].payload).toEqual({ postId: post.id, event: "revalidation.failed" });
    expect(sender.sent.at(-1)?.text).toContain(`postId: ${post.id}`);
    // Ni el secreto, ni el dominio, ni los tags aparecen en logs ni en `lastError`.
    const everything = JSON.stringify([logs, await outboxRows(bw.h.migrator)]);
    expect(everything).not.toMatch(new RegExp(`${SECRET_A}|${SECRET_B}|inmo-a[.]example|tenant:`));
  });

  it("idempotencia: una segunda pasada no vuelve a llamar al sitio", async () => {
    await setup();
    await bw.publishPost("ownerA");
    bw.h.clock.advance(1_000);
    const run = runner();
    await run.runOnce(bw.h.clock);
    const calls = site.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(await run.runOnce(bw.h.clock)).toMatchObject({ claimed: 0 });
    expect(site.calls).toHaveLength(calls);
  });

  it("un payload con forma inesperada falla el job (no se descarta en silencio): evento desconocido, ids mezclados, id invalido o claves de mas", async () => {
    await setup();
    const bad: Array<Record<string, unknown>> = [
      { postId: randomUUID(), event: "post.hackeado" },
      { postId: randomUUID(), propertyId: randomUUID(), event: "post.updated" },
      { postId: "no-es-un-uuid", event: "post.updated" },
      { postId: randomUUID(), event: "post.updated", titulo: "x" },
      { postId: randomUUID() },
    ];
    for (const [index, payload] of bad.entries()) {
      await bw.q(
        `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey","nextRunAt","payload")
         VALUES ($1,'revalidate',$2,$3,$4::jsonb)`,
        [bw.tenantId.a, `x:bad:${String(index)}`, bw.h.clock.now(), JSON.stringify(payload)],
      );
    }
    expect(await runA()).toMatchObject({ retried: bad.length });
    expect(site.calls).toHaveLength(0);
  });

  it("el outbox rechaza en el alta un payload con datos de la nota (titulo, contenido, autor, tenant)", async () => {
    const { enqueue } = await import("../../src/shared/outbox/index.js");
    const { withTenantContext } = await import("../../src/shared/tenancy/index.js");
    for (const payload of [
      { postId: randomUUID(), event: "post.updated", title: "Titulo" },
      { postId: randomUUID(), event: "post.updated", content: "texto" },
      { postId: randomUUID(), event: "post.updated", authorName: "Ana" },
      { postId: randomUUID(), event: "post.updated", tenantId: bw.tenantId.b },
    ]) {
      await expect(
        withTenantContext(bw.h.sequelize, bw.tenantId.a, () =>
          enqueue({ type: "revalidate", idempotencyKey: `k:${randomUUID()}`, payload }, bw.h.clock),
        ),
      ).rejects.toThrow(/payload invalido/);
    }
  });
});
