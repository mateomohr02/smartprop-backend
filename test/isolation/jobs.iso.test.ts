import type { OutboxJobType } from "@smartprop/shared";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FakeClock } from "../../src/shared/clock/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import {
  diffSnapshots,
  snapshotTenant,
  startIsolationWorld,
} from "../../test-utils/isolation-world.js";
import { clearOutbox, insertJob, outboxRows } from "../../test-utils/outbox.js";
import {
  CRON_CASES,
  OUTBOX_JOB_CASES,
  REQUIRED_JOB_TYPES,
  type JobObservation,
} from "./cases/job-cases.js";
import { readProductionSources, scanRegistrations } from "./engine/source-scan.js";

/**
 * SEC-09 / SEC-12 GENERADOS POR JOB. Los jobs a cubrir salen de dos fuentes: los tipos declarados en
 * `packages/shared` (`OUTBOX_JOB_TYPES`) y lo que el codigo de `src/` registra (`registry.register(...)`,
 * `cronTask(...)`). Cada uno se corre para A con datos de B presentes y se verifica que B no cambio.
 * Uno registrado sin caso en `cases/job-cases.ts` hace fallar la suite.
 */
const world = await startIsolationWorld();
const registrations = scanRegistrations(readProductionSources());
const jobTypes = [...new Set([...REQUIRED_JOB_TYPES, ...registrations.handlerTypes.keys()])].sort();
const cronNames = [
  ...new Set([...Object.keys(CRON_CASES), ...registrations.cronNames.keys()]),
].sort();
const START = "2026-11-11T12:00:00.000Z";

afterAll(async () => {
  await world.stop();
});

describe("aislamiento · cobertura de jobs y crons registrados", () => {
  it("el escaneo de src/ entiende todas las llamadas de registro (sin registros opacos)", () => {
    expect(registrations.problems).toEqual([]);
  });

  it("todo tipo de job del outbox (declarado o con handler registrado) tiene caso", () => {
    const missing = jobTypes.filter((type) => !(type in OUTBOX_JOB_CASES));
    expect(
      missing.map(
        (type) =>
          `Job '${type}' SIN caso de aislamiento: agregue su entrada en test/isolation/cases/job-cases.ts (OUTBOX_JOB_CASES).`,
      ),
    ).toEqual([]);
  });

  it("todo cron registrado tiene caso, y no hay casos de crons que ya no existen", () => {
    const missing = [...registrations.cronNames.keys()].filter((name) => !(name in CRON_CASES));
    const orphans = Object.keys(CRON_CASES).filter((name) => !registrations.cronNames.has(name));
    expect([
      ...missing.map(
        (name) =>
          `Cron '${name}' SIN caso de aislamiento: agregue su entrada en test/isolation/cases/job-cases.ts (CRON_CASES).`,
      ),
      ...orphans.map((name) => `Caso huerfano: el cron '${name}' ya no esta registrado.`),
    ]).toEqual([]);
  });

  it("todo handler registrado en src/ corresponde a un tipo declarado en packages/shared", () => {
    const unknown = [...registrations.handlerTypes.keys()].filter(
      (type) => !REQUIRED_JOB_TYPES.includes(type),
    );
    expect(unknown).toEqual([]);
  });

  describe("el escaneo detecta registros nuevos (prueba del propio escaneo)", () => {
    it("encuentra un handler y un cron, ignora comentarios y definiciones", () => {
      const found = scanRegistrations([
        {
          file: "worker/worker.ts",
          text: [
            "// registry.register(variable, h) en un comentario no cuenta",
            'registry.register("email", handler);',
            'cronTask("resumen-diario", 1000, clock, task, deps);',
          ].join("\n"),
        },
        { file: "worker/scheduler.ts", text: "export function cronTask(name: string) {}" },
      ]);
      expect([...found.handlerTypes.keys()]).toEqual(["email"]);
      expect([...found.cronNames.keys()]).toEqual(["resumen-diario"]);
      expect(found.problems).toEqual([]);
    });

    it("informa un registro sin literal (no se puede saber que job es)", () => {
      const found = scanRegistrations([
        {
          file: "worker/x.ts",
          text: "registry.register(type, handler); cronTask(name, 1, c, t, d);",
        },
      ]);
      expect(found.problems).toHaveLength(2);
    });
  });
});

for (const type of jobTypes) {
  describe(`aislamiento · job '${type}' (SEC-09 / SEC-12)`, () => {
    const jobCase = OUTBOX_JOB_CASES[type as OutboxJobType] as
      (typeof OUTBOX_JOB_CASES)[OutboxJobType] | undefined;
    let clock: FakeClock;
    let observations: JobObservation[];
    let aJobId: string;
    let bJobId: string;

    const build = (wrap?: (job: { tenantId: string | null }) => void) => {
      const inner = jobCase!.handler(world, (observation) => observations.push(observation));
      const registry = new HandlerRegistry().register(type as OutboxJobType, async (job) => {
        wrap?.(job);
        await inner(job);
      });
      return createOutboxRunner({
        sequelize: world.sequelize,
        registry,
        jitter: () => 0,
        config: { backoffBaseMs: 1_000, backoffMaxMs: 60_000, maxAttempts: 3 },
      });
    };

    beforeEach(async () => {
      if (!jobCase) return;
      await clearOutbox(world.migrator);
      await jobCase.prepare?.(world);
      clock = new FakeClock(START);
      observations = [];
      const due = clock.now();
      const payloadOf = async (
        tenantId: string | null,
      ): Promise<Record<string, unknown> | undefined> =>
        jobCase.payloadFor ? await jobCase.payloadFor(world, tenantId) : jobCase.payload;
      const aPayload = await payloadOf(world.seed.a.id);
      aJobId = await insertJob(world.migrator, {
        tenantId: world.seed.a.id,
        type,
        key: `iso:${type}:a`,
        nextRunAt: due,
        ...(aPayload ? { payload: aPayload } : {}),
      });
      const bPayload = await payloadOf(world.seed.b.id);
      bJobId = await insertJob(world.migrator, {
        tenantId: world.seed.b.id,
        type,
        key: `iso:${type}:b`,
        nextRunAt: due,
        ...(bPayload ? { payload: bPayload } : {}),
      });
      if (jobCase.hasGlobalJobs) {
        const globalPayload = await payloadOf(null);
        await insertJob(world.migrator, {
          tenantId: null,
          type,
          key: `iso:${type}:global`,
          nextRunAt: due,
          ...(globalPayload ? { payload: globalPayload } : {}),
        });
      }
    });

    const globalRows = async () =>
      JSON.stringify(await outboxRows(world.migrator, `"tenantId" IS NULL`));

    it("tiene caso de aislamiento registrado", () => {
      expect(
        jobCase,
        `Job '${type}' SIN caso: agregue su entrada en test/isolation/cases/job-cases.ts`,
      ).toBeDefined();
    });

    it("SEC-09 · corrido para A con datos de B presentes: solo toca A y B no cambia", async () => {
      if (!jobCase) return expect.fail(`Job '${type}' sin caso`);
      const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);
      const beforeGlobal = await globalRows();
      const summary = await build().runOnce(clock, { tenantIds: [world.seed.a.id] });

      expect(summary.claimed).toBe(1);
      expect(summary.done).toBe(1);
      expect(observations.map((o) => o.jobId)).toEqual([aJobId]);
      for (const observation of observations) {
        expect(observation.seenTenantIds, "el handler vio filas de otro tenant").toEqual(
          observation.seenTenantIds.filter((id) => id === world.seed.a.id),
        );
        expect(observation.crossTenantWrites).toBe(0);
      }
      const [aJob] = await outboxRows(world.migrator, `"id" = '${aJobId}'`);
      expect(aJob?.status).toBe("done");
      expect(diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id))).toEqual(
        [],
      );
      const [bJob] = await outboxRows(world.migrator, `"id" = '${bJobId}'`);
      expect([bJob?.status, bJob?.attempts]).toEqual(["pending", 0]);
      expect(await globalRows(), "un job dirigido a A no toca los globales").toBe(beforeGlobal);
    });

    it("SEC-12 · corrido para B, el estado de A no cambia (simetria)", async () => {
      if (!jobCase) return expect.fail(`Job '${type}' sin caso`);
      const beforeA = await snapshotTenant(world.migrator, world.seed.a.id);
      await build().runOnce(clock, { tenantIds: [world.seed.b.id] });
      expect(observations.map((o) => o.jobId)).toEqual([bJobId]);
      expect(diffSnapshots(beforeA, await snapshotTenant(world.migrator, world.seed.a.id))).toEqual(
        [],
      );
    });

    it("pasada completa: cada handler corre en la transaccion de SU tenant y ve solo sus filas", async () => {
      if (!jobCase) return expect.fail(`Job '${type}' sin caso`);
      await build().runOnce(clock);
      const byTenant = observations.filter((o) => o.jobTenantId !== null);
      expect(byTenant.map((o) => o.jobTenantId).sort()).toEqual(
        [world.seed.a.id, world.seed.b.id].sort(),
      );
      for (const observation of byTenant) {
        expect(
          observation.seenTenantIds.every((id) => id === observation.jobTenantId),
          `el job de ${observation.jobTenantId} vio filas de ${observation.seenTenantIds.join(",")}`,
        ).toBe(true);
        expect(observation.crossTenantWrites).toBe(0);
      }
      for (const observation of observations.filter((o) => o.jobTenantId === null)) {
        expect(observation.seenTenantIds, "un job global no ve datos de ningun tenant").toEqual([]);
      }
    });

    it("falla del job en A: se reintenta con backoff y B no cambia", async () => {
      if (!jobCase) return expect.fail(`Job '${type}' sin caso`);
      const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);
      const runner = build((job) => {
        if (job.tenantId === world.seed.a.id) throw new Error("fallo simulado del proveedor");
      });
      const summary = await runner.runOnce(clock, { tenantIds: [world.seed.a.id] });
      expect(summary.retried).toBe(1);
      const [aJob] = await outboxRows(world.migrator, `"id" = '${aJobId}'`);
      expect([aJob?.status, aJob?.attempts]).toEqual(["pending", 1]);
      expect(aJob!.nextRunAt.getTime()).toBeGreaterThan(clock.now().getTime());
      expect(diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id))).toEqual(
        [],
      );
    });

    it("idempotencia: una segunda pasada no vuelve a ejecutar lo ya hecho", async () => {
      if (!jobCase) return expect.fail(`Job '${type}' sin caso`);
      const runner = build();
      await runner.runOnce(clock);
      const executed = observations.length;
      const again = await runner.runOnce(clock);
      expect(again.claimed).toBe(0);
      expect(observations).toHaveLength(executed);
    });
  });
}

describe("aislamiento · crons registrados (SEC-09)", () => {
  it("hay un caso por cron registrado (catalog-reassign y media-orphans)", () => {
    expect([...registrations.cronNames.keys()].sort()).toEqual(Object.keys(CRON_CASES).sort());
  });

  for (const name of cronNames) {
    it(`SEC-09 · cron '${name}': corrido para A con datos de B presentes, B no cambia`, async () => {
      const cronCase = CRON_CASES[name];
      expect(
        cronCase,
        `Cron '${name}' SIN caso: agregue su entrada en test/isolation/cases/job-cases.ts (CRON_CASES).`,
      ).toBeDefined();
      await cronCase!.prepare?.(world);
      const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);
      await cronCase!.run(world, new FakeClock(START), [world.seed.a.id]);
      expect(diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id))).toEqual(
        [],
      );
      await cronCase!.verify?.(world);
    });

    it(`SEC-12 · cron '${name}': una pasada sobre TODOS los tenants procesa a cada uno en SU transaccion (ninguno queda sin procesar ni cruzado)`, async () => {
      const cronCase = CRON_CASES[name];
      expect(cronCase, `Cron '${name}' sin caso`).toBeDefined();
      await cronCase!.prepare?.(world);
      expect(
        cronCase!.verifyAll,
        `Cron '${name}' SIN verifyAll: agregue la comprobacion de la pasada sobre todos los tenants en test/isolation/cases/job-cases.ts`,
      ).toBeDefined();
      await cronCase!.run(world, new FakeClock(START), [world.seed.a.id, world.seed.b.id]);
      await cronCase!.verifyAll!(world);
    });
  }
});
