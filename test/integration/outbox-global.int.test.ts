import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { initModels } from "../../src/db/models/index.js";
import { createMigrator } from "../../src/db/migrator.js";
import { FakeClock } from "../../src/shared/clock/index.js";
import {
  createOutboxRunner,
  enqueue,
  HandlerRegistry,
  type JobContext,
  type RunnerConfig,
} from "../../src/shared/outbox/index.js";
import { withSystemContext } from "../../src/shared/tenancy/index.js";
import { inContext } from "../../test-utils/db-context.js";
import { connectSequelize, revertedDownTo } from "../../test-utils/migrations.js";
import { clearOutbox, insertJob, outboxRows } from "../../test-utils/outbox.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

const START = "2026-06-01T12:00:00.000Z";

describe("outbox · alertas globales (tenantId nulo) bajo contexto system (Postgres real, rol app)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let seed: SeedResult;
  let clock: FakeClock;

  const makeRunner = (registry: HandlerRegistry, config: Partial<RunnerConfig> = {}) =>
    createOutboxRunner({
      sequelize,
      registry,
      jitter: () => 0,
      config: { backoffBaseMs: 1_000, backoffMaxMs: 60_000, maxAttempts: 3, ...config },
    });
  const alertRegistry = (handler: (job: JobContext) => Promise<void>) =>
    new HandlerRegistry().register("admin_alert", handler);
  const enqueueAlert = (key: string) =>
    withSystemContext(sequelize, () =>
      enqueue({ type: "admin_alert", idempotencyKey: key, payload: { kind: "alerta" } }, clock),
    );
  const jobByKey = async (key: string) =>
    (await outboxRows(migrator, `"idempotencyKey" = 'global:${key}'`))[0]!;

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    sequelize = connectSequelize(pg.appUri);
    initModels(sequelize);
    seed = await seedTwoTenants(migrator);
  });

  beforeEach(async () => {
    await clearOutbox(migrator);
    clock = new FakeClock(START);
  });

  afterAll(async () => {
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  it("procesa un admin_alert global una sola vez: idempotente aunque se corra de nuevo", async () => {
    await enqueueAlert("a1");
    const seen: JobContext[] = [];
    const runner = makeRunner(
      alertRegistry(async (job) => {
        seen.push(job);
      }),
    );
    const first = await runner.runOnce(clock);
    expect(first).toMatchObject({ claimed: 1, done: 1, globalErrors: 0 });
    const second = await runner.runOnce(clock);
    expect(second).toMatchObject({ claimed: 0, done: 0 });
    clock.advance(10_000_000);
    await runner.runOnce(clock);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      tenantId: null,
      type: "admin_alert",
      idempotencyKey: "global:a1",
      attempt: 1,
      payload: { kind: "alerta" },
    });
    expect(await jobByKey("a1")).toMatchObject({ status: "done", attempts: 1, lastError: null });
  });

  it("dos runners en paralelo no ejecutan la misma alerta dos veces (SKIP LOCKED)", async () => {
    for (let i = 0; i < 6; i += 1) await enqueueAlert(`par-${i}`);
    const executions = new Map<string, number>();
    const registry = alertRegistry(async (job) => {
      executions.set(job.id, (executions.get(job.id) ?? 0) + 1);
    });
    const [one, two] = await Promise.all([
      makeRunner(registry, { batchSize: 2 }).runOnce(clock),
      makeRunner(registry, { batchSize: 2 }).runOnce(clock),
    ]);
    expect(one.done + two.done).toBe(6);
    expect(executions.size).toBe(6);
    expect([...executions.values()].every((n) => n === 1)).toBe(true);
  });

  it("reintenta con backoff y termina done al recuperarse", async () => {
    await enqueueAlert("retry");
    let failures = 2;
    const runner = makeRunner(
      alertRegistry(async () => {
        if (failures > 0) {
          failures -= 1;
          throw new Error("fallo transitorio");
        }
      }),
    );
    expect(await runner.runOnce(clock)).toMatchObject({ claimed: 1, retried: 1 });
    let row = await jobByKey("retry");
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    expect(row.nextRunAt.getTime() - clock.now().getTime()).toBe(500);

    clock.advance(499);
    expect(await runner.runOnce(clock)).toMatchObject({ claimed: 0 });
    clock.advance(1);
    expect(await runner.runOnce(clock)).toMatchObject({ claimed: 1, retried: 1 });
    row = await jobByKey("retry");
    expect(row.nextRunAt.getTime() - clock.now().getTime()).toBe(1_000);

    clock.advance(1_000);
    expect(await runner.runOnce(clock)).toMatchObject({ claimed: 1, done: 1 });
    expect(await jobByKey("retry")).toMatchObject({ status: "done", attempts: 3, lastError: null });
  });

  it("pasa a failed al agotar maxAttempts y no vuelve a tocarse", async () => {
    await enqueueAlert("agota");
    let calls = 0;
    const runner = makeRunner(
      alertRegistry(async () => {
        calls += 1;
        throw new Error("siempre falla");
      }),
    );
    for (let i = 0; i < 3; i += 1) {
      await runner.runOnce(clock);
      clock.advance(120_000);
    }
    const row = await jobByKey("agota");
    expect(row).toMatchObject({ status: "failed", attempts: 3 });
    expect(row.lastError).toBe("Error: siempre falla");
    clock.advance(10_000_000);
    expect(await runner.runOnce(clock)).toMatchObject({ claimed: 0 });
    expect(calls).toBe(3);
  });

  it("una reserva vencida con los intentos agotados se cierra como failed sin reejecutar", async () => {
    await insertJob(migrator, {
      tenantId: null,
      type: "admin_alert",
      key: "global:caido",
      nextRunAt: clock.now(),
      attempts: 3,
    });
    let calls = 0;
    const summary = await makeRunner(
      alertRegistry(async () => {
        calls += 1;
      }),
    ).runOnce(clock);
    expect(summary).toMatchObject({ claimed: 0, failed: 1 });
    expect(calls).toBe(0);
    expect(await jobByKey("caido")).toMatchObject({ status: "failed" });
    expect((await jobByKey("caido")).lastError).toMatch(/LeaseExpired/);
  });

  it("lastError de una alerta global no guarda datos personales", async () => {
    await enqueueAlert("pii");
    await makeRunner(
      alertRegistry(async () => {
        throw new Error("fallo con ana.perez@example.com");
      }),
    ).runOnce(clock);
    const row = await jobByKey("pii");
    expect(row.lastError).not.toMatch(/ana\.perez|@example/);
  });

  it("no procesa filas sin tenant de otro tipo ni sin handler: queda reintentando", async () => {
    await insertJob(migrator, {
      tenantId: null,
      type: "email",
      key: "global:otro-tipo",
      nextRunAt: clock.now(),
    });
    let calls = 0;
    const summary = await makeRunner(
      new HandlerRegistry()
        .register("email", async () => {
          calls += 1;
        })
        .register("admin_alert", async () => {
          calls += 1;
        }),
    ).runOnce(clock);
    expect(summary).toMatchObject({ claimed: 0 });
    expect(calls).toBe(0);
    expect(await jobByKey("otro-tipo")).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("las pasadas globales y las de tenant conviven: cada una cierra solo lo suyo", async () => {
    await enqueueAlert("g1");
    const aJob = await insertJob(migrator, {
      tenantId: seed.a.id,
      key: "a-1",
      nextRunAt: clock.now(),
    });
    const registry = new HandlerRegistry()
      .register("email", async () => {})
      .register("admin_alert", async () => {});
    const summary = await makeRunner(registry).runOnce(clock);
    expect(summary).toMatchObject({ tenants: 2, claimed: 2, done: 2, tenantErrors: 0 });
    expect(await jobByKey("g1")).toMatchObject({ status: "done" });
    expect((await outboxRows(migrator, `"id" = '${aJob}'`))[0]).toMatchObject({ status: "done" });
  });

  describe("migracion 010 · down y up", () => {
    it("`down` retira las politicas de system y restaura el trigger; `up` las vuelve a crear", async () => {
      const migratorOrm = connectSequelize(pg.migratorUri);
      const appClient = await pg.connect("app");
      const api = createMigrator(migratorOrm);
      const policies = async () =>
        (
          await migrator.query<{ tablename: string; policyname: string }>(
            `SELECT tablename, policyname FROM pg_policies
             WHERE schemaname = 'public' AND policyname LIKE 'system_%' ORDER BY 1, 2`,
          )
        ).rows.map((row) => `${row.tablename}.${row.policyname}`);

      expect(await policies()).toEqual([
        "Charge.system_charge_lookup", // D43 (055): lectura puntual de Charge por id (posterior a la 010).
        "OutboxJob.system_null_select",
        "OutboxJob.system_null_update",
        "Subscription.system_provider_lookup",
        "Tenant.system_read",
        "Tenant.system_update",
      ]);
      // Todo lo posterior a la 010 va encima: se revierte primero.
      const toRevert = revertedDownTo("010-system-worker-policies");
      const reverted = await api.down({ step: toRevert.length });
      expect(reverted.map((m) => m.name)).toEqual(toRevert);
      expect(await policies()).toEqual(["Tenant.system_read"]);

      // Sin la 010, system no ve las filas globales ni puede cambiar status.
      await inContext(appClient, { role: "system" }, async (c) => {
        expect((await c.query(`SELECT 1 FROM "OutboxJob"`)).rowCount).toBe(0);
        const updated = await c.query(`UPDATE "Tenant" SET "status" = 'blocked'`);
        expect(updated.rowCount).toBe(0);
      });

      await api.up();
      await appClient.end();
      await migratorOrm.close();
      expect(await policies()).toEqual([
        "Charge.system_charge_lookup",
        "OutboxJob.system_null_select",
        "OutboxJob.system_null_update",
        // M8-02 (D24): la lectura puntual de Subscription por id del proveedor es posterior a la 010 y vuelve con el `up`.
        "Subscription.system_provider_lookup",
        "Tenant.system_read",
        "Tenant.system_update",
      ]);
    });
  });
});
