import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { initModels } from "../../src/db/models/index.js";
import { FakeClock } from "../../src/shared/clock/index.js";
import {
  createOutboxRunner,
  enqueue,
  HandlerRegistry,
  OutboxEnqueueError,
  type JobContext,
  type RunnerConfig,
} from "../../src/shared/outbox/index.js";
import {
  openContext,
  runWithContext,
  withSuperadminContext,
  withSystemContext,
  withTenantContext,
} from "../../src/shared/tenancy/index.js";
import { PgAdvisoryLocker } from "../../src/worker/advisory-lock.js";
import { runCron } from "../../src/worker/cron.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import {
  clearOutbox,
  emailHandler,
  FakeEmailProvider,
  insertJob,
  outboxRows,
} from "../../test-utils/outbox.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

const LEAD = "6f1c1f0e-3b0c-4a53-9d37-0a8f6d3b1c11";
const START = "2026-06-01T12:00:00.000Z";

describe("outbox y worker (Postgres real, rol app)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let seed: SeedResult;
  let clock: FakeClock;

  const makeRunner = (
    registry: HandlerRegistry,
    config: Partial<RunnerConfig> = {},
    instance: Sequelize = sequelize,
  ) =>
    createOutboxRunner({
      sequelize: instance,
      registry,
      jitter: () => 0, // espera determinista: la mitad fija del backoff
      config: { backoffBaseMs: 1_000, backoffMaxMs: 60_000, maxAttempts: 3, ...config },
    });
  const registryWith = (handler: (job: JobContext) => Promise<void>) =>
    new HandlerRegistry().register("email", handler);
  const jobOf = async (id: string) => (await outboxRows(migrator, `"id" = '${id}'`))[0]!;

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

  describe("enqueue", () => {
    it("inserta el job en la transaccion del dato: commit lo deja, rollback lo descarta", async () => {
      await withTenantContext(sequelize, seed.a.id, async () => {
        await enqueue(
          {
            type: "revalidate",
            idempotencyKey: `lead:${LEAD}:revalidate`,
            payload: { leadId: LEAD },
          },
          clock,
        );
      });
      const open = await openContext(sequelize, { kind: "tenant", tenantId: seed.a.id });
      await runWithContext(open.context, () =>
        enqueue({ type: "revalidate", idempotencyKey: "rolled-back" }, clock),
      );
      await open.rollback();

      const rows = await outboxRows(migrator);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tenantId: seed.a.id,
        type: "revalidate",
        status: "pending",
        attempts: 0,
        idempotencyKey: `${seed.a.id}:lead:${LEAD}:revalidate`,
      });
      expect(rows[0]!.nextRunAt.toISOString()).toBe(START);
    });

    it("el tenantId sale del contexto y la clave queda aislada por tenant", async () => {
      for (const tenant of [seed.a, seed.b]) {
        await withTenantContext(sequelize, tenant.id, () =>
          enqueue({ type: "email", idempotencyKey: "misma-clave" }, clock),
        );
      }
      const rows = await outboxRows(migrator);
      expect(rows.map((row) => row.tenantId).sort()).toEqual([seed.a.id, seed.b.id].sort());
    });

    it("es idempotente: repetir la clave no duplica ni aborta la transaccion", async () => {
      await withTenantContext(sequelize, seed.a.id, async () => {
        await enqueue({ type: "email", idempotencyKey: "dup" }, clock);
        await enqueue({ type: "email", idempotencyKey: "dup" }, clock);
        await enqueue({ type: "email", idempotencyKey: "otra" }, clock); // la transaccion sigue viva
      });
      expect(await outboxRows(migrator)).toHaveLength(2);
    });

    it("falla fuera de un contexto", async () => {
      await expect(enqueue({ type: "email", idempotencyKey: "x" }, clock)).rejects.toThrow(
        /contexto/,
      );
    });

    it("rechaza payloads con PII y no inserta nada", async () => {
      await withTenantContext(sequelize, seed.a.id, async () => {
        for (const payload of [
          { email: "ana@example.com" },
          { phone: "+54 351 555 0101" },
          { name: "Ana" },
          { body: "hola" },
        ]) {
          await expect(
            enqueue({ type: "email", idempotencyKey: "pii", payload }, clock),
          ).rejects.toThrow(OutboxEnqueueError);
        }
      });
      expect(await outboxRows(migrator)).toHaveLength(0);
    });

    it("admin_alert global: system y superadmin insertan con tenantId nulo; otros tipos, no", async () => {
      await withSystemContext(sequelize, () =>
        enqueue({ type: "admin_alert", idempotencyKey: "alerta-system", payload: {} }, clock),
      );
      await withSuperadminContext(sequelize, () =>
        enqueue({ type: "admin_alert", idempotencyKey: "alerta-super" }, clock),
      );
      const rows = await outboxRows(migrator);
      expect(rows.map((row) => row.tenantId)).toEqual([null, null]);
      expect(rows.map((row) => row.idempotencyKey).sort()).toEqual([
        "global:alerta-super",
        "global:alerta-system",
      ]);

      await withSystemContext(sequelize, async () => {
        await expect(enqueue({ type: "email", idempotencyKey: "x" }, clock)).rejects.toThrow(
          /admin_alert/,
        );
      });
    });
  });

  describe("runOnce", () => {
    it("procesa un job: handler con clave de idempotencia, queda done con attempts = 1", async () => {
      await withTenantContext(sequelize, seed.a.id, () =>
        enqueue({ type: "email", idempotencyKey: "feliz", payload: { leadId: LEAD } }, clock),
      );
      const seen: JobContext[] = [];
      const summary = await makeRunner(
        registryWith(async (job) => {
          seen.push(job);
        }),
      ).runOnce(clock);

      expect(summary).toMatchObject({ claimed: 1, done: 1, retried: 0, failed: 0, lost: 0 });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        tenantId: seed.a.id,
        type: "email",
        idempotencyKey: `${seed.a.id}:feliz`,
        attempt: 1,
        payload: { leadId: LEAD },
      });
      const [row] = await outboxRows(migrator);
      expect(row).toMatchObject({ status: "done", attempts: 1, lastError: null });
    });

    it("no toma jobs futuros ni los ya cerrados", async () => {
      const later = new Date(clock.now().getTime() + 5_000);
      await withTenantContext(sequelize, seed.a.id, async () => {
        await enqueue({ type: "email", idempotencyKey: "futuro", runAt: later }, clock);
      });
      let calls = 0;
      const runner = makeRunner(
        registryWith(async () => {
          calls += 1;
        }),
      );
      await runner.runOnce(clock);
      expect(calls).toBe(0);
      clock.advance(5_000);
      await runner.runOnce(clock);
      await runner.runOnce(clock);
      expect(calls).toBe(1);
    });

    it("reintenta con espera creciente y termina done al recuperarse", async () => {
      await withTenantContext(sequelize, seed.a.id, () =>
        enqueue({ type: "email", idempotencyKey: "reintento" }, clock),
      );
      let failures = 2;
      const runner = makeRunner(
        registryWith(async () => {
          if (failures > 0) {
            failures -= 1;
            throw new Error("fallo transitorio");
          }
        }),
      );
      const id = (await outboxRows(migrator))[0]!.id;

      expect(await runner.runOnce(clock)).toMatchObject({ claimed: 1, retried: 1 });
      let row = await jobOf(id);
      expect(row).toMatchObject({ status: "pending", attempts: 1 });
      expect(row.nextRunAt.getTime() - clock.now().getTime()).toBe(500); // 1.er fallo: base/2

      // Antes de vencer la espera no se reintenta.
      clock.advance(499);
      expect(await runner.runOnce(clock)).toMatchObject({ claimed: 0 });
      clock.advance(1);
      expect(await runner.runOnce(clock)).toMatchObject({ claimed: 1, retried: 1 });
      row = await jobOf(id);
      expect(row.attempts).toBe(2);
      expect(row.nextRunAt.getTime() - clock.now().getTime()).toBe(1_000); // 2.o fallo: base

      clock.advance(1_000);
      expect(await runner.runOnce(clock)).toMatchObject({ claimed: 1, done: 1 });
      expect(await jobOf(id)).toMatchObject({ status: "done", attempts: 3, lastError: null });
    });

    it("pasa a failed al agotar maxAttempts y no vuelve a tocarlo", async () => {
      await withTenantContext(sequelize, seed.a.id, () =>
        enqueue({ type: "email", idempotencyKey: "agota" }, clock),
      );
      let calls = 0;
      const runner = makeRunner(
        registryWith(async () => {
          calls += 1;
          throw new Error("siempre falla");
        }),
      );
      for (let i = 0; i < 3; i += 1) {
        await runner.runOnce(clock);
        clock.advance(120_000);
      }
      const row = (await outboxRows(migrator))[0]!;
      expect(row).toMatchObject({ status: "failed", attempts: 3 });
      expect(row.lastError).toBe("Error: siempre falla");
      expect(calls).toBe(3);

      clock.advance(10_000_000);
      expect(await runner.runOnce(clock)).toMatchObject({ claimed: 0 });
      expect(calls).toBe(3);
    });

    it("lastError no guarda datos personales aunque el handler los incluya en el mensaje", async () => {
      await withTenantContext(sequelize, seed.a.id, () =>
        enqueue({ type: "email", idempotencyKey: "pii-error" }, clock),
      );
      await makeRunner(
        registryWith(async () => {
          throw new Error("rechazado: ana.perez@example.com tel +54 9 351 555-0101");
        }),
      ).runOnce(clock);
      const row = (await outboxRows(migrator))[0]!;
      expect(row.lastError).not.toMatch(/ana\.perez|@example|555/);
      expect(row.lastError).toContain("[redacted:email]");
    });

    it("un tipo sin handler registrado cuenta como fallo del intento", async () => {
      await withTenantContext(sequelize, seed.a.id, () =>
        enqueue({ type: "revalidate", idempotencyKey: "sin-handler" }, clock),
      );
      const summary = await makeRunner(new HandlerRegistry()).runOnce(clock);
      expect(summary).toMatchObject({ claimed: 1, retried: 1 });
      expect((await outboxRows(migrator))[0]!.lastError).toMatch(/NoHandler/);
    });

    it("un handler que excede la reserva se corta y se reintenta", async () => {
      await withTenantContext(sequelize, seed.a.id, () =>
        enqueue({ type: "email", idempotencyKey: "cuelga" }, clock),
      );
      let aborted = false;
      const summary = await makeRunner(
        registryWith(
          (job) =>
            new Promise<void>(() => {
              job.signal.addEventListener("abort", () => {
                aborted = true;
              });
            }),
        ),
        { leaseMs: 50 },
      ).runOnce(clock);
      expect(summary).toMatchObject({ claimed: 1, retried: 1 });
      expect(aborted).toBe(true);
      expect((await outboxRows(migrator))[0]!.lastError).toMatch(/HandlerTimeout/);
    });

    it("el handler corre sin transaccion abierta: la fila queda libre mientras se ejecuta", async () => {
      await withTenantContext(sequelize, seed.a.id, () =>
        enqueue({ type: "email", idempotencyKey: "libre" }, clock),
      );
      let lockedWhileRunning: boolean | undefined;
      let reservedUntil: number | undefined;
      await makeRunner(
        registryWith(async (job) => {
          const other = await pg.connect("app");
          try {
            await other.query("BEGIN");
            await other.query(`SELECT set_config('app.tenant_id', $1, true)`, [seed.a.id]);
            // Si alguien retuviera la fila, NOWAIT fallaria con 55P03.
            const result = await other
              .query(`SELECT 1 FROM "OutboxJob" WHERE "id" = $1 FOR UPDATE NOWAIT`, [job.id])
              .then(
                () => false,
                (error: { code?: string }) => error.code === "55P03",
              );
            lockedWhileRunning = result;
            await other.query("ROLLBACK");
          } finally {
            await other.end();
          }
          reservedUntil = (await jobOf(job.id)).nextRunAt.getTime();
        }),
      ).runOnce(clock);
      expect(lockedWhileRunning).toBe(false);
      expect(reservedUntil).toBe(clock.now().getTime() + 60_000); // reserva por leaseMs
    });

    it("reserva vencida: un job que cayo se reintenta y, si ya agoto intentos, se cierra sin ejecutarse", async () => {
      const due = new Date(clock.now().getTime() - 1);
      const retried = await insertJob(migrator, {
        tenantId: seed.a.id,
        key: "cayo-1",
        nextRunAt: due,
        attempts: 1,
      });
      const exhausted = await insertJob(migrator, {
        tenantId: seed.a.id,
        key: "cayo-3",
        nextRunAt: due,
        attempts: 3,
      });
      const calls: number[] = [];
      const summary = await makeRunner(
        registryWith(async (job) => {
          calls.push(job.attempt);
        }),
      ).runOnce(clock);
      expect(summary).toMatchObject({ claimed: 1, done: 1, failed: 1 });
      expect(calls).toEqual([2]);
      expect(await jobOf(retried)).toMatchObject({ status: "done", attempts: 2 });
      expect(await jobOf(exhausted)).toMatchObject({ status: "failed", attempts: 3 });
      expect((await jobOf(exhausted)).lastError).toMatch(/LeaseExpired/);
    });

    it("si otro runner retomo la fila, este no pisa su resultado (lost)", async () => {
      await withTenantContext(sequelize, seed.a.id, () =>
        enqueue({ type: "email", idempotencyKey: "retomado" }, clock),
      );
      const summary = await makeRunner(
        registryWith(async (job) => {
          // Simula que la reserva vencio y otro runner la retomo (attempts + 1).
          await migrator.query(
            `UPDATE "OutboxJob" SET "attempts" = "attempts" + 1 WHERE "id" = $1`,
            [job.id],
          );
        }),
      ).runOnce(clock);
      expect(summary).toMatchObject({ claimed: 1, lost: 1, done: 0 });
      expect(await outboxRows(migrator)).toMatchObject([{ status: "pending", attempts: 2 }]);
    });

    it("dos runners concurrentes (SKIP LOCKED) ejecutan cada job exactamente una vez", async () => {
      const total = 40;
      await withTenantContext(sequelize, seed.a.id, async () => {
        for (let i = 0; i < total; i += 1) {
          await enqueue({ type: "email", idempotencyKey: `c-${i}` }, clock);
        }
      });
      const runs = new Map<string, number>();
      const handler = async (job: JobContext): Promise<void> => {
        runs.set(job.id, (runs.get(job.id) ?? 0) + 1);
        await new Promise((resolve) => setTimeout(resolve, 5));
      };
      const second = connectSequelize(pg.appUri);
      initModels(second); // mismos modelos sobre otra conexion: segundo "proceso"
      try {
        const [one, two] = await Promise.all([
          makeRunner(registryWith(handler), { batchSize: 5 }, sequelize).runOnce(clock),
          makeRunner(registryWith(handler), { batchSize: 5 }, second).runOnce(clock),
        ]);
        expect(one.done + two.done).toBe(total);
        expect(one.claimed).toBeGreaterThan(0);
        expect(two.claimed).toBeGreaterThan(0); // de verdad se repartieron el trabajo
      } finally {
        await second.close();
      }
      expect(runs.size).toBe(total);
      expect([...runs.values()].every((count) => count === 1)).toBe(true);
      const rows = await outboxRows(migrator);
      expect(rows.every((row) => row.status === "done" && row.attempts === 1)).toBe(true);
    });
  });

  describe("idempotencia (FUN-02)", () => {
    it("con el proveedor caido el job queda pendiente y se envia UNA sola vez al volver", async () => {
      const provider = new FakeEmailProvider();
      provider.down = true;
      await withTenantContext(sequelize, seed.a.id, () =>
        enqueue(
          {
            type: "email",
            idempotencyKey: `lead:${LEAD}:notify-tenant`,
            payload: { leadId: LEAD },
          },
          clock,
        ),
      );
      const runner = makeRunner(registryWith(emailHandler(provider)), { maxAttempts: 10 });

      await runner.runOnce(clock);
      clock.advance(30_000);
      await runner.runOnce(clock);
      expect(provider.sends).toBe(0);
      expect(provider.attempts).toBe(2);
      expect((await outboxRows(migrator))[0]).toMatchObject({ status: "pending", attempts: 2 });

      provider.down = false;
      clock.advance(60_000);
      await runner.runOnce(clock);
      clock.advance(60_000);
      await runner.runOnce(clock); // ya esta done: no se vuelve a enviar
      expect(provider.sends).toBe(1);
      expect(provider.attempts).toBe(3);
      expect((await outboxRows(migrator))[0]).toMatchObject({ status: "done" });
    });

    it("si cae despues del efecto y antes de cerrar, el reintento no duplica el envio", async () => {
      const provider = new FakeEmailProvider();
      await withTenantContext(sequelize, seed.a.id, () =>
        enqueue({ type: "email", idempotencyKey: "cae-despues" }, clock),
      );
      let crashAfterSend = true;
      const runner = makeRunner(
        registryWith(async (job) => {
          await emailHandler(provider)(job); // el efecto ocurre
          if (crashAfterSend) {
            crashAfterSend = false;
            throw new Error("caida tras el envio"); // pero el job no se cierra bien
          }
        }),
      );
      await runner.runOnce(clock);
      expect(provider.sends).toBe(1);
      clock.advance(60_000);
      await runner.runOnce(clock);
      expect(provider.attempts).toBe(2); // se reintento...
      expect(provider.sends).toBe(1); // ...sin duplicar
      expect((await outboxRows(migrator))[0]).toMatchObject({ status: "done", attempts: 2 });
    });

    it("ejecutar dos veces el mismo job (misma clave) no duplica el efecto", async () => {
      const provider = new FakeEmailProvider();
      const handler = emailHandler(provider);
      const job: JobContext = {
        id: LEAD,
        type: "email",
        tenantId: seed.a.id,
        payload: {},
        idempotencyKey: "k",
        attempt: 1,
        clock,
        signal: new AbortController().signal,
      };
      await handler(job);
      await handler({ ...job, attempt: 2 });
      expect(provider.sends).toBe(1);
    });
  });

  describe("advisory lock del cron (dos instancias)", () => {
    it("solo una instancia ejecuta el cron a la vez; la otra sigue de largo", async () => {
      const one = new PgAdvisoryLocker(pg.appUri);
      const two = new PgAdvisoryLocker(pg.appUri);
      try {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let started!: () => void;
        const running = new Promise<void>((resolve) => {
          started = resolve;
        });
        let runs = 0;
        const task = async (): Promise<void> => {
          runs += 1;
          started();
          await gate;
        };

        const first = runCron("nightly-summary", clock, task, { locker: one });
        await running;
        expect(await runCron("nightly-summary", clock, task, { locker: two })).toEqual({
          ran: false,
          reason: "locked",
        });
        // Misma instancia: el candado de sesion es reentrante, pero el locker lo rechaza igual.
        expect(await runCron("nightly-summary", clock, task, { locker: one })).toEqual({
          ran: false,
          reason: "locked",
        });
        // Otro nombre no esta bloqueado.
        expect(await runCron("otro", clock, async () => undefined, { locker: two })).toEqual({
          ran: true,
        });
        release();
        expect(await first).toEqual({ ran: true });
        expect(runs).toBe(1);

        // Liberado: la otra instancia ya puede.
        expect(
          await runCron("nightly-summary", clock, async () => undefined, { locker: two }),
        ).toEqual({ ran: true });
      } finally {
        await one.close();
        await two.close();
      }
    });

    it("el candado se libera si el proceso (la sesion) muere", async () => {
      const one = new PgAdvisoryLocker(pg.appUri);
      const two = new PgAdvisoryLocker(pg.appUri);
      try {
        expect(await one.tryAcquire("cron:crash")).not.toBeNull();
        expect(await two.tryAcquire("cron:crash")).toBeNull();
        await one.close(); // equivale a que el proceso muera: Postgres cierra la sesion
        // Postgres libera el candado de forma asincrona al detectar el cierre de la sesion:
        // se reintenta hasta un tope en vez de asumir que ya ocurrio (evita una prueba intermitente).
        let taken = await two.tryAcquire("cron:crash");
        for (let attempt = 0; taken === null && attempt < 50; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          taken = await two.tryAcquire("cron:crash");
        }
        expect(taken).not.toBeNull();
        await taken?.release();
      } finally {
        await one.close();
        await two.close();
      }
    });

    it("se libera aunque el cron falle", async () => {
      const one = new PgAdvisoryLocker(pg.appUri);
      const two = new PgAdvisoryLocker(pg.appUri);
      try {
        await expect(
          runCron("falla", clock, () => Promise.reject(new Error("x")), { locker: one }),
        ).rejects.toThrow("x");
        expect(await runCron("falla", clock, async () => undefined, { locker: two })).toEqual({
          ran: true,
        });
      } finally {
        await one.close();
        await two.close();
      }
    });
  });
});
