import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OutboxJobModel, initModels } from "../../src/db/models/index.js";
import { FakeClock } from "../../src/shared/clock/index.js";
import {
  createOutboxRunner,
  enqueue,
  HandlerRegistry,
  type JobContext,
} from "../../src/shared/outbox/index.js";
import { withSystemContext, withTenantContext } from "../../src/shared/tenancy/index.js";
import {
  execRowCount,
  expectSqlState,
  inContext,
  selectRows,
} from "../../test-utils/db-context.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { clearOutbox, insertJob, outboxRows } from "../../test-utils/outbox.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

const START = "2026-06-01T12:00:00.000Z";

describe("aislamiento · outbox y worker (SEC-09 / SEC-12, Postgres real, rol app)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let app: Client;
  let sequelize: Sequelize;
  let seed: SeedResult;
  let clock: FakeClock;
  let aIds: string[];
  let bIds: string[];
  let globalId: string;

  const runner = (registry: HandlerRegistry) =>
    createOutboxRunner({
      sequelize,
      registry,
      jitter: () => 0,
      config: { backoffBaseMs: 1_000, backoffMaxMs: 60_000, maxAttempts: 3 },
    });
  const registry = (handler: (job: JobContext) => Promise<void>) =>
    new HandlerRegistry().register("email", handler);

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    sequelize = connectSequelize(pg.appUri);
    initModels(sequelize);
    seed = await seedTwoTenants(migrator);
  });

  beforeEach(async () => {
    await clearOutbox(migrator);
    clock = new FakeClock(START);
    const due = clock.now();
    const make = async (tenantId: string, prefix: string, count: number) => {
      const ids: string[] = [];
      for (let i = 0; i < count; i += 1) {
        ids.push(
          await insertJob(migrator, {
            tenantId,
            key: `${prefix}-${i}`,
            nextRunAt: due,
            payload: { template: `de_${prefix}` },
          }),
        );
      }
      return ids;
    };
    aIds = await make(seed.a.id, "a", 3);
    bIds = await make(seed.b.id, "b", 4);
    globalId = await insertJob(migrator, {
      tenantId: null,
      type: "admin_alert",
      key: "global-1",
      nextRunAt: due,
    });
  });

  afterAll(async () => {
    await app?.end();
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  const snapshot = async (ids: string[]) =>
    (await outboxRows(migrator, `"id" = ANY('{${ids.join(",")}}'::uuid[])`)).map((row) => ({
      id: row.id,
      status: row.status,
      attempts: row.attempts,
      nextRunAt: row.nextRunAt.toISOString(),
      lastError: row.lastError,
      updatedAt: row.updatedAt.toISOString(),
    }));

  it("SEC-09: procesar el tenant A con jobs de B presentes no toca ninguna fila de B", async () => {
    const bBefore = await snapshot(bIds);
    const globalBefore = await snapshot([globalId]);
    const seenTenants = new Set<string | null>();

    const summary = await runner(
      registry(async (job) => {
        seenTenants.add(job.tenantId);
      }),
    ).runOnce(clock, { tenantIds: [seed.a.id] });

    expect(summary).toMatchObject({ tenants: 1, claimed: 3, done: 3 });
    expect([...seenTenants]).toEqual([seed.a.id]);
    expect(await snapshot(bIds)).toEqual(bBefore); // estado, intentos, espera, error y updatedAt intactos
    expect(await snapshot([globalId])).toEqual(globalBefore);
    const aRows = await snapshot(aIds);
    expect(aRows.every((row) => row.status === "done" && row.attempts === 1)).toBe(true);
  });

  it("SEC-09: tambien al fallar, los reintentos de A no cambian los contadores de B", async () => {
    const bBefore = await snapshot(bIds);
    const summary = await runner(
      registry(async () => {
        throw new Error("fallo");
      }),
    ).runOnce(clock, { tenantIds: [seed.a.id] });
    expect(summary).toMatchObject({ claimed: 3, retried: 3 });
    expect(await snapshot(bIds)).toEqual(bBefore);
    const aRows = await snapshot(aIds);
    expect(aRows.every((row) => row.status === "pending" && row.attempts === 1)).toBe(true);
  });

  it("SEC-12: con todos los tenants, cada job se ejecuta una vez y solo ve datos de su tenant", async () => {
    const executions = new Map<string, number>();
    const leaks: string[] = [];
    const handler = async (job: JobContext): Promise<void> => {
      executions.set(job.id, (executions.get(job.id) ?? 0) + 1);
      // El handler abre su propio contexto de tenant (como lo haran los handlers reales).
      await withTenantContext(sequelize, job.tenantId!, async ({ transaction }) => {
        const visible = await selectRows<{ tenantId: string }>(
          sequelize,
          `SELECT DISTINCT "tenantId" FROM "OutboxJob"`,
          { transaction },
        );
        for (const row of visible) if (row.tenantId !== job.tenantId) leaks.push(row.tenantId);
        // Intento de escribir sobre el otro tenant: no afecta a ninguna fila.
        const other = job.tenantId === seed.a.id ? seed.b.id : seed.a.id;
        const touched = await execRowCount(
          sequelize,
          `UPDATE "OutboxJob" SET "status" = 'failed' WHERE "tenantId" = $1`,
          { bind: [other], transaction },
        );
        if (touched !== 0) leaks.push(`escribio ${touched} filas de ${other}`);
      });
    };

    const summary = await runner(registry(handler)).runOnce(clock);
    // La alerta global (sin tenant) tambien se reclama; sin handler de admin_alert queda reintentando.
    expect(summary).toMatchObject({
      tenants: 2,
      claimed: 8,
      done: 7,
      retried: 1,
      tenantErrors: 0,
      globalErrors: 0,
    });
    expect(leaks).toEqual([]);
    expect([...executions.keys()].sort()).toEqual([...aIds, ...bIds].sort());
    expect([...executions.values()].every((n) => n === 1)).toBe(true);
    // Cada fila quedo cerrada por su propio tenant.
    const rows = await outboxRows(migrator, `"tenantId" IS NOT NULL`);
    expect(rows.every((row) => row.status === "done" && row.attempts === 1)).toBe(true);
  });

  it("una pasada limitada a un tenant no toca las filas globales salvo que se pida (includeGlobal)", async () => {
    const before = await snapshot([globalId]);
    let calls = 0;
    const reg = new HandlerRegistry().register("admin_alert", async () => {
      calls += 1;
    });
    await runner(reg).runOnce(clock, { tenantIds: [seed.a.id] });
    expect(calls).toBe(0);
    expect(await snapshot([globalId])).toEqual(before);

    const summary = await runner(reg).runOnce(clock, { tenantIds: [], includeGlobal: true });
    expect(summary).toMatchObject({ tenants: 0, claimed: 1, done: 1 });
    expect(calls).toBe(1);
    // Los jobs de A y B siguen intactos.
    expect((await snapshot([...aIds, ...bIds])).every((row) => row.status === "pending")).toBe(
      true,
    );
  });

  it("system solo ve las filas sin tenant: no lee ninguna de A ni B, y el ORM sigue vedado", async () => {
    await inContext(app, { role: "system" }, async (client) => {
      const { rows } = await client.query<{ id: string }>(`SELECT "id" FROM "OutboxJob"`);
      expect(rows.map((row) => row.id)).toEqual([globalId]);
      const updated = await client.query(
        `UPDATE "OutboxJob" SET "status" = 'failed' WHERE "tenantId" IS NOT NULL`,
      );
      expect(updated.rowCount).toBe(0);
      const deleted = await client.query(`DELETE FROM "OutboxJob"`);
      expect(deleted.rowCount).toBe(0);
      // No puede insertar jobs de un tenant, solo eventos globales.
      await expectSqlState(
        client.query(
          `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey") VALUES ($1,'email','sys-a')`,
          [seed.a.id],
        ),
        "42501",
      );
    });
    await withSystemContext(sequelize, async () => {
      await expect(OutboxJobModel.findAll({ where: {} })).rejects.toThrow(/system/);
    });
    expect(await snapshot([...aIds, ...bIds])).toHaveLength(7);
  });

  it("sin app.tenant_id el rol app no ve ningun job (SEC-10 aplicado a la cola)", async () => {
    await inContext(app, null, async (client) => {
      const { rows } = await client.query(`SELECT * FROM "OutboxJob"`);
      expect(rows).toHaveLength(0);
    });
  });

  it("enqueue en el contexto de A nunca crea jobs de B ni lee los de B", async () => {
    await withTenantContext(sequelize, seed.a.id, async ({ transaction }) => {
      await enqueue({ type: "email", idempotencyKey: "nuevo", payload: {} }, clock);
      const visible = await OutboxJobModel.findAll({
        where: { tenantId: seed.a.id },
        transaction,
      });
      expect(visible.every((job) => job.tenantId === seed.a.id)).toBe(true);
      // Una clave que existe en B no se puede usar para pisar ni ver el job de B.
      const bRows = await selectRows(sequelize, `SELECT * FROM "OutboxJob" WHERE "tenantId" = $1`, {
        bind: [seed.b.id],
        transaction,
      });
      expect(bRows).toHaveLength(0);
    });
    const created = await outboxRows(migrator, `"idempotencyKey" = '${seed.a.id}:nuevo'`);
    expect(created).toHaveLength(1);
    expect(created[0]!.tenantId).toBe(seed.a.id);
    expect(await outboxRows(migrator, `"tenantId" = '${seed.b.id}'`)).toHaveLength(4);
  });
});
