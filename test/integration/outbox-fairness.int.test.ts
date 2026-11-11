import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { initModels } from "../../src/db/models/index.js";
import { FakeClock, type Clock } from "../../src/shared/clock/index.js";
import {
  createOutboxRunner,
  HandlerRegistry,
  type JobContext,
  type RunnerConfig,
} from "../../src/shared/outbox/index.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { clearOutbox, insertJob, outboxRows } from "../../test-utils/outbox.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

const START = "2026-06-01T12:00:00.000Z";

describe("outbox · reserva por job y equidad entre tenants (Postgres real, rol app)", () => {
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
  const emailRegistry = (handler: (job: JobContext) => Promise<void>) =>
    new HandlerRegistry().register("email", handler);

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

  describe("reserva por job", () => {
    it("20 jobs lentos con FakeClock no pierden intentos: cada uno tiene su propia reserva", async () => {
      for (let i = 0; i < 20; i += 1) {
        await insertJob(migrator, {
          tenantId: seed.a.id,
          key: `lento-${i}`,
          nextRunAt: clock.now(),
        });
      }
      // Cada job "tarda" 10 s del reloj; la reserva dura 60 s. Con una reserva por lote, a partir del 7.o
      // job la reserva ya habria vencido antes de ejecutarlo.
      const summary = await makeRunner(
        emailRegistry(async () => {
          clock.advance(10_000);
        }),
        { leaseMs: 60_000, batchSize: 20 },
      ).runOnce(clock);

      expect(summary).toMatchObject({ claimed: 20, done: 20, retried: 0, failed: 0, lost: 0 });
      const rows = await outboxRows(migrator);
      expect(rows).toHaveLength(20);
      expect(rows.every((row) => row.status === "done" && row.attempts === 1)).toBe(true);
      expect(rows.every((row) => row.lastError === null)).toBe(true);
    });

    it("si la reserva vence antes de ejecutar, el job se devuelve SIN consumir el intento", async () => {
      const id = await insertJob(migrator, {
        tenantId: seed.a.id,
        key: "vence-antes",
        nextRunAt: clock.now(),
      });
      const base = clock.now().getTime();
      // 1.a lectura (claim): base. 2.a (antes de ejecutar): ya paso la reserva. 3.a (devolver) y resto: base.
      const script = [0, 60_001, 0];
      const scripted: Clock = { now: () => new Date(base + (script.shift() ?? 0)) };
      let calls = 0;
      const summary = await makeRunner(
        emailRegistry(async () => {
          calls += 1;
        }),
        { leaseMs: 60_000 },
      ).runOnce(scripted, { tenantIds: [seed.a.id] });

      // Se devolvio una vez (lost = 1), se volvio a reclamar y se ejecuto una sola vez con attempt 1.
      expect(summary).toMatchObject({ claimed: 1, done: 1, lost: 1, retried: 0, failed: 0 });
      expect(calls).toBe(1);
      const [row] = await outboxRows(migrator, `"id" = '${id}'`);
      expect(row).toMatchObject({ status: "done", attempts: 1, lastError: null });
    });
  });

  describe("equidad entre tenants (round-robin)", () => {
    const seedBacklog = async (aJobs: number) => {
      await migrator.query(
        `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey","nextRunAt")
         SELECT $1, 'email', 'a-' || g, $2 FROM generate_series(1, $3) g`,
        [seed.a.id, clock.now(), aJobs],
      );
      await insertJob(migrator, { tenantId: seed.b.id, key: "b-unico", nextRunAt: clock.now() });
    };

    it("A con 500 jobs y B con 1: B se procesa en la primera ronda", async () => {
      await seedBacklog(500);
      const summary = await makeRunner(
        emailRegistry(async () => {}),
        { batchSize: 20, maxBatchesPerTenant: 1 },
      ).runOnce(clock);

      // Una ronda = un lote por tenant: 20 de A (o menos) y el unico de B.
      expect(summary).toMatchObject({ tenants: 2, claimed: 21, done: 21 });
      const b = await outboxRows(migrator, `"tenantId" = '${seed.b.id}'`);
      expect(b.map((row) => row.status)).toEqual(["done"]);
      const aDone = await outboxRows(migrator, `"tenantId" = '${seed.a.id}' AND "status" = 'done'`);
      expect(aDone).toHaveLength(20);
    });

    it("con varias rondas se intercalan: el job de B corre antes del segundo lote de A", async () => {
      await seedBacklog(60);
      const order: Array<string | null> = [];
      await makeRunner(
        emailRegistry(async (job) => {
          order.push(job.tenantId);
        }),
        { batchSize: 20, maxBatchesPerTenant: 10 },
      ).runOnce(clock);

      expect(order).toHaveLength(61);
      const firstB = order.indexOf(seed.b.id);
      expect(firstB).toBeGreaterThanOrEqual(0);
      // Como mucho un lote completo de A (20) lo precede.
      expect(firstB).toBeLessThanOrEqual(20);
      expect(order.filter((tenant) => tenant === seed.a.id)).toHaveLength(60);
    });
  });
});
