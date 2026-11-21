import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import type { Model, ModelStatic, Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initModels } from "../../src/db/models/index.js";
import { MetricEventModel } from "../../src/db/models/metric-event.model.js";
import { MetricRejectionModel } from "../../src/db/models/metric-rejection.model.js";
import { SearchEventModel } from "../../src/db/models/search-event.model.js";
import { TenantGuardError } from "../../src/db/tenant-guard.js";
import {
  PARTITION_LOCK_TIMEOUT,
  PARTITION_STATEMENT_TIMEOUT,
} from "../../src/db/metric-partition-admin.js";
import { createDailySaltRepository } from "../../src/db/repositories/daily-salt.repository.js";
import { FakeClock } from "../../src/shared/clock/index.js";
import {
  checkMetricPartitionHorizon,
  horizonLevel,
} from "../../src/worker/jobs/check-metric-partition-horizon.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import {
  createPgPartitionAdmin,
  ensureMetricPartitions,
} from "../../src/db/ensure-metric-partitions.js";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

const HASH = "a".repeat(64);

/**
 * Esquema de metricas (migraciones 020 y 021): particiones diarias de `MetricEvent` con RLS propio, CHECKs,
 * append-only, `MetricRejection` (una fila por tenant, dia y motivo, capa atada al motivo) y `SearchEvent`.
 * Mas `db:ensure-partitions` (365 dias, `lock_timeout`, reintento), la verificacion de horizonte del worker (solo lectura)
 * y `DailySalt` contra un Postgres real (el rol `app` NO puede crear tablas).
 */
describe("esquema de metricas y particiones (M6-02)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let app: Client;
  let sequelize: Sequelize;
  let seed: SeedResult;

  beforeAll(async () => {
    pg = await startPostgres({ metricPartitions: { from: "2026-11-10", to: "2026-11-13" } });
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    sequelize = connectSequelize(pg.appUri);
    initModels(sequelize);
    seed = await seedTwoTenants(migrator);
  }, 240_000);
  afterAll(async () => {
    await sequelize?.close();
    await app?.end();
    await migrator?.end();
    await pg?.stop();
  });

  const insertEvent = (tenantId: string, overrides: Record<string, unknown> = {}) => {
    const row = {
      id: randomUUID(),
      tenantId,
      day: "2026-11-11",
      eventType: "page_view",
      pageType: "home",
      section: null,
      device: "desktop",
      locale: "es",
      visitorDayHash: HASH,
      occurredAt: "2026-11-11T12:00:00Z",
      ...overrides,
    };
    const columns = Object.keys(row);
    return {
      sql: `INSERT INTO "MetricEvent" (${columns.map((c) => `"${c}"`).join(",")})
            VALUES (${columns.map((_, i) => `$${i + 1}`).join(",")})`,
      values: Object.values(row),
    };
  };

  describe("particiones diarias", () => {
    it("la migracion crea de ayer a +7 dias (UTC) y las particiones llevan RLS forzado y politica", async () => {
      const today = await migrator.query<{ d: string }>(
        `SELECT to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS d`,
      );
      const days = await createPgPartitionAdmin(pg.migratorUri).existingDays();
      const clock = new FakeClock(`${today.rows[0]!.d}T12:00:00Z`);
      const wanted = await ensureMetricPartitions(
        { admin: createPgPartitionAdmin(pg.migratorUri), horizonDays: 7 },
        clock,
      );
      // La migracion ya las creo todas: el comando no tiene nada que hacer.
      expect(wanted.created).toEqual([]);
      expect(days.length).toBeGreaterThanOrEqual(9);

      const { rows } = await migrator.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        owner: string;
        policies: string;
      }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) AS owner,
                (SELECT count(*) FROM pg_policies p WHERE p.tablename = c.relname AND p.policyname = 'tenant_isolation')::text AS policies
         FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
         WHERE p.relname = 'MetricEvent'`,
      );
      expect(rows.length).toBeGreaterThanOrEqual(9);
      for (const row of rows) {
        expect(row.relrowsecurity, row.relname).toBe(true);
        expect(row.relforcerowsecurity, row.relname).toBe(true);
        expect(row.owner, row.relname).toBe("migrator");
        expect(row.policies, row.relname).toBe("1");
      }
    });

    it("el rol app NO puede crear particiones ni tablas (D18): el job necesita su conexion con DDL", async () => {
      await expectSqlState(
        app.query(
          `CREATE TABLE "MetricEvent_20990101" PARTITION OF "MetricEvent" FOR VALUES FROM ('2099-01-01') TO ('2099-01-02')`,
        ),
        "42501",
      );
      await expectSqlState(
        app.query(`ALTER TABLE "MetricEvent" DETACH PARTITION "MetricEvent_20261111"`),
        "42501",
      );
      await expectSqlState(app.query(`DROP TABLE "MetricEvent_20261111"`), "42501");
    });

    it("ensureMetricPartitions crea lo que falta, es idempotente y deja las particiones listas para insertar", async () => {
      const admin = createPgPartitionAdmin(pg.migratorUri);
      const clock = new FakeClock("2030-06-15T23:30:00Z");
      const first = await ensureMetricPartitions({ admin, horizonDays: 3 }, clock);
      expect(first.created).toEqual([
        "2030-06-14",
        "2030-06-15",
        "2030-06-16",
        "2030-06-17",
        "2030-06-18",
      ]);
      const second = await ensureMetricPartitions({ admin, horizonDays: 3 }, clock);
      expect(second).toEqual({ created: [], existing: 5 });
      // Insertable por el rol app a traves del padre, en la particion correcta.
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const { sql, values } = insertEvent(seed.a.id, {
          day: "2030-06-16",
          occurredAt: "2030-06-16T00:00:00Z",
        });
        await c.query(sql, values);
        const { rows } = await c.query<{ relname: string }>(
          `SELECT (SELECT relname FROM pg_class WHERE oid = e.tableoid) AS relname FROM "MetricEvent" e WHERE e."day" = '2030-06-16'`,
        );
        expect(rows.map((r) => r.relname)).toEqual(["MetricEvent_20300616"]);
      });
    });

    it("una pasada concurrente de dos replicas no deja la base a medias (la segunda falla o no hace nada)", async () => {
      const clock = new FakeClock("2031-01-10T12:00:00Z");
      const results = await Promise.allSettled([
        ensureMetricPartitions(
          { admin: createPgPartitionAdmin(pg.migratorUri), horizonDays: 20 },
          clock,
        ),
        ensureMetricPartitions(
          { admin: createPgPartitionAdmin(pg.migratorUri), horizonDays: 20 },
          clock,
        ),
      ]);
      expect(results.some((r) => r.status === "fulfilled")).toBe(true);
      // Una pasada posterior converge: todas existen.
      const again = await ensureMetricPartitions(
        { admin: createPgPartitionAdmin(pg.migratorUri), horizonDays: 20 },
        clock,
      );
      expect(again.created).toEqual([]);
    });

    it("db:ensure-partitions deja ayer + hoy + 365 dias, es idempotente y no toca lo que ya existe", async () => {
      const admin = createPgPartitionAdmin(pg.migratorUri);
      const clock = new FakeClock("2040-01-01T10:00:00Z");
      const first = await ensureMetricPartitions({ admin }, clock);
      expect(first.created).toHaveLength(367);
      expect(first.created[0]).toBe("2039-12-31");
      expect(first.created.at(-1)).toBe("2040-12-31"); // 2040 bisiesto: hoy + 365
      const second = await ensureMetricPartitions({ admin }, clock);
      expect(second).toEqual({ created: [], existing: 367 });
      // Todas con RLS forzado (revision de una muestra: la primera, una del medio y la ultima).
      for (const name of ["MetricEvent_20391231", "MetricEvent_20400615", "MetricEvent_20401231"]) {
        const { rows } = await migrator.query<{ f: boolean; r: boolean }>(
          `SELECT relforcerowsecurity AS f, relrowsecurity AS r FROM pg_class WHERE relname = $1`,
          [name],
        );
        expect(rows[0], name).toEqual({ f: true, r: true });
      }
    }, 120_000);

    it("lock_timeout: con el padre bloqueado el lote falla en ~2 s (no se queda esperando), reintenta y termina al liberarse", async () => {
      const holder = await pg.connect("migrator");
      const clock = new FakeClock("2045-03-01T10:00:00Z");
      const retries: number[] = [];
      try {
        await holder.query("BEGIN");
        await holder.query(`LOCK TABLE "MetricEvent" IN ACCESS EXCLUSIVE MODE`);
        const startedAt = Date.now();
        const result = await ensureMetricPartitions(
          {
            admin: createPgPartitionAdmin(pg.migratorUri),
            horizonDays: 2,
            attempts: 3,
            // Al primer reintento (ya vencio el lock_timeout) el otro proceso suelta el candado.
            sleep: async () => {
              await holder.query("ROLLBACK");
            },
            onRetry: ({ attempt }) => retries.push(attempt),
          },
          clock,
        );
        const elapsed = Date.now() - startedAt;
        expect(retries).toEqual([1]);
        expect(elapsed).toBeGreaterThanOrEqual(1_800); // espero el lock_timeout de 2 s
        expect(elapsed).toBeLessThan(9_000);
        expect(result.created).toHaveLength(4);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await holder.end();
      }
    }, 60_000);

    it("lock_timeout y statement_timeout quedan fijados SOLO dentro de la transaccion del lote (SET LOCAL)", async () => {
      // Con el padre bloqueado y sin reintentos, el error es `lock_not_available` (55P03): lo corta lock_timeout.
      const holder = await pg.connect("migrator");
      try {
        await holder.query("BEGIN");
        await holder.query(`LOCK TABLE "MetricEvent" IN ACCESS EXCLUSIVE MODE`);
        await expect(
          createPgPartitionAdmin(pg.migratorUri).createPartitions(["2046-01-01"]),
        ).rejects.toMatchObject({ code: "55P03" });
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await holder.end();
      }
      // Nada quedo a medias y los tiempos son los acordados.
      expect(await createPgPartitionAdmin(pg.migratorUri).existingDays()).not.toContain(
        "2046-01-01",
      );
      expect(PARTITION_LOCK_TIMEOUT).toBe("2s");
      expect(PARTITION_STATEMENT_TIMEOUT).toBe("10s");
    }, 60_000);

    it("horizonte (solo lectura, con el rol app): mide los dias que quedan y alerta < 60; critico < 3", async () => {
      const admin = createPgPartitionAdmin(pg.migratorUri);
      const recorded: Array<{ errorType: string; message: string; tenantId?: string | null }> = [];
      const errorLog = {
        recordError: (input: { errorType: string; message: string; tenantId?: string | null }) => {
          recorded.push(input);
          return Promise.resolve({ recorded: true, shouldAlert: false });
        },
      };
      // Con partitions a +365 (2040) y el reloj en 2040-01-01: ok.
      await ensureMetricPartitions({ admin }, new FakeClock("2040-01-01T10:00:00Z"));
      const ok = await checkMetricPartitionHorizon(
        { sequelize, errorLog },
        new FakeClock("2040-01-01T10:00:00Z"),
      );
      expect(ok.level).toBe("ok");
      expect(ok.days).toBeGreaterThanOrEqual(365);
      expect(recorded).toEqual([]);
      // Quedan ~52 dias (la ultima particion es la del 2045-03-03, de la prueba del candado): alerta.
      const low = await checkMetricPartitionHorizon(
        { sequelize, errorLog },
        new FakeClock("2045-01-10T10:00:00Z"),
      );
      expect(horizonLevel(low.days)).toBe("warn");
      // Ya no queda nada por delante: critico.
      const critical = await checkMetricPartitionHorizon(
        { sequelize, errorLog },
        new FakeClock("2060-01-01T10:00:00Z"),
      );
      expect(critical.level).toBe("critical");
      expect(recorded.map((r) => r.errorType)).toEqual([
        "MetricPartitionHorizonLow",
        "MetricPartitionHorizonCritical",
      ]);
      for (const row of recorded) {
        expect(row.tenantId).toBeUndefined();
        expect(row.message).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|@/);
      }
    }, 120_000);

    it("la verificacion de horizonte no escribe nada en las particiones ni crea tablas (rol app, solo lectura)", async () => {
      const before = await createPgPartitionAdmin(pg.migratorUri).existingDays();
      await checkMetricPartitionHorizon({ sequelize }, new FakeClock("2026-11-11T12:00:00Z"));
      expect(await createPgPartitionAdmin(pg.migratorUri).existingDays()).toEqual(before);
    });
  });

  describe("MetricEvent: append-only, RLS y CHECKs", () => {
    it("el rol app inserta y lee, no actualiza ni vacia; borra solo lo de SU tenant (retencion, M6-03)", async () => {
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const { sql, values } = insertEvent(seed.a.id);
        await c.query(sql, values);
        expect(await countRows(c, "MetricEvent", `"tenantId" = '${seed.a.id}'`)).toBeGreaterThan(0);
      });
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(`UPDATE "MetricEvent" SET "locale" = 'pt'`), "42501"),
      );
      // M6-03: `app` puede DELETE (la retencion del crudo con resumen, por tenant); RLS lo acota al tenant del contexto.
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const { sql, values } = insertEvent(seed.a.id);
        await c.query(sql, values);
        const foreign = await c.query(`DELETE FROM "MetricEvent" WHERE "tenantId" = $1`, [
          seed.b.id,
        ]);
        expect(foreign.rowCount, "A no borra eventos de B").toBe(0);
        const own = await c.query(`DELETE FROM "MetricEvent" WHERE "tenantId" = $1`, [seed.a.id]);
        expect(own.rowCount, "A si borra los suyos").toBeGreaterThan(0);
      });
      for (const role of ["system", "superadmin"] as const) {
        await inContext(app, { role }, async (c) => {
          expect((await c.query(`DELETE FROM "MetricEvent"`)).rowCount, role).toBe(0);
        });
      }
      await expectSqlState(app.query(`TRUNCATE "MetricEvent"`), "42501");
    });

    it("un tenant no puede insertar eventos de otro (WITH CHECK) ni verlos", async () => {
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const { sql, values } = insertEvent(seed.b.id);
        await expectSqlState(c.query(sql, values), "42501");
      });
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        expect(await countRows(c, "MetricEvent", `"tenantId" = '${seed.b.id}'`)).toBe(0);
      });
    });

    it("sin tenant (o con superadmin / system) no hay filas de metricas, en el padre ni en sus particiones", async () => {
      for (const table of [
        "MetricEvent",
        "MetricEvent_20261111",
        "MetricRejection",
        "SearchEvent",
      ]) {
        expect(await countRows(app, table), table).toBe(0);
        for (const role of ["superadmin", "system"] as const) {
          await inContext(app, { role }, async (c) => {
            expect(await countRows(c, table), `${table} como ${role}`).toBe(0);
          });
          // Aunque tenga tenant fijado: la politica solo vale para el contexto de tenant plano.
          await inContext(app, { role, tenantId: seed.a.id }, async (c) => {
            expect(await countRows(c, table), `${table} como ${role} con tenant`).toBe(0);
          });
        }
      }
    });

    it("CHECKs: tipo, pagina, seccion, canal, dispositivo, idioma, pais, region, hash y dia", async () => {
      const bad: Array<[string, Record<string, unknown>]> = [
        ["eventType", { eventType: "inventado" }],
        ["pageType", { pageType: "otra" }],
        ["section sin section_view", { section: "hero" }],
        ["section_view sin section", { eventType: "section_view", section: null }],
        ["section invalida", { eventType: "section_view", section: "nada" }],
        ["channel", { channel: "otro" }],
        ["platform", { platform: "otra" }],
        ["campaign vacia", { campaign: "" }],
        ["campaign con HTML", { campaign: "<script>x</script>" }],
        ["campaign con comillas", { campaign: "a'b" }],
        ["campaign con acento", { campaign: "ñandú" }],
        ["campaign de 101 caracteres", { campaign: "a".repeat(101) }],
        ["device", { device: "tv" }],
        ["locale", { locale: "fr" }],
        ["country", { country: "ARG" }],
        ["region", { region: "abcd" }],
        ["visitorDayHash", { visitorDayHash: "no-es-un-hash" }],
        ["day distinto de occurredAt (UTC)", { day: "2026-11-12" }],
      ];
      for (const [label, overrides] of bad) {
        const { sql, values } = insertEvent(seed.a.id, overrides);
        await expectSqlState(migrator.query(sql, values), "23514").catch((error: unknown) => {
          throw new Error(`${label}: ${String(error)}`);
        });
      }
      // Los validos de borde entran.
      const ok = insertEvent(seed.a.id, {
        eventType: "section_view",
        section: "hero",
        channel: "direct",
        platform: null,
        country: "AR",
        region: "S",
        campaign: "Verano_2026.promo~1 x",
      });
      await migrator.query(ok.sql, ok.values);
    });

    it("una fila sin particion para su dia es un error (no se guarda en ningun lado)", async () => {
      const { sql, values } = insertEvent(seed.a.id, {
        day: "2099-01-01",
        occurredAt: "2099-01-01T00:00:00Z",
      });
      await expectSqlState(migrator.query(sql, values), "23514");
    });

    it("la clave es (day, id): el mismo id en otro dia no choca, en el mismo dia si", async () => {
      const id = randomUUID();
      const a = insertEvent(seed.a.id, { id });
      await migrator.query(a.sql, a.values);
      await expectSqlState(migrator.query(a.sql, a.values), "23505");
      const other = insertEvent(seed.a.id, {
        id,
        day: "2026-11-12",
        occurredAt: "2026-11-12T12:00:00Z",
      });
      await migrator.query(other.sql, other.values);
    });
  });

  describe("MetricRejection y SearchEvent", () => {
    it("una fila por tenant, dia y motivo; la capa debe ser la del motivo (CHECKs)", async () => {
      // Días fijos y lejanos: el seed de la base de pruebas inserta rechazos del día actual.
      const insert = (reason: string, layer: number | null, count = 1, day = "2001-01-01") =>
        migrator.query(
          `INSERT INTO "MetricRejection" ("tenantId","day","reason","layer","count") VALUES ($1,$2,$3,$4,$5)`,
          [seed.a.id, day, reason, layer, count],
        );
      await insert("bot_user_agent", 3);
      await expectSqlState(insert("bot_user_agent", 3), "23505");
      await insert("bot_user_agent", 3, 1, "2001-01-02");
      await expectSqlState(insert("spam_referrer", 3, 1, "2001-01-03"), "23514");
      await expectSqlState(insert("duplicate", 4, 1, "2001-01-03"), "23514");
      await expectSqlState(insert("invalid_payload", null, -1, "2001-01-03"), "23514");
      await expectSqlState(insert("inventado", null, 1, "2001-01-03"), "23514");
      await insert("visitor_rate_exceeded", 4, 5, "2001-01-03");
      await insert("duplicate", null, 1, "2001-01-03");
    });

    it("SearchEvent: CHECKs de filtros, precios, cantidades y hash", async () => {
      const insert = (overrides: Record<string, unknown> = {}) => {
        const row = {
          tenantId: seed.a.id,
          day: "2026-11-11",
          occurredAt: "2026-11-11T12:00:00Z",
          visitorDayHash: HASH,
          filtersKey: "k",
          locale: "es",
          resultCount: 4,
          ...overrides,
        };
        const columns = Object.keys(row);
        return migrator.query(
          `INSERT INTO "SearchEvent" (${columns.map((c) => `"${c}"`).join(",")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(",")})`,
          Object.values(row),
        );
      };
      await insert();
      await insert({ operation: "rent", currency: "ARS", priceMin: 100, priceMax: 200, rooms: 2 });
      for (const bad of [
        { locale: "fr" },
        { propertyType: "Casa" },
        { locality: "pa_rana" },
        { neighborhood: "centro<b>" },
        { locality: "" },
        { operation: "otra" },
        { currency: "JPY" },
        { priceMin: 10, priceMax: 5, currency: "USD" },
        { priceMin: 10 }, // precio sin moneda
        { rooms: 0 },
        { resultCount: -1 },
        { resultCount: 100_001 },
        { visitorDayHash: "x" },
        { day: "2026-11-12" },
      ]) {
        await expectSqlState(insert(bad), "23514");
      }
    });
  });

  describe("DailySalt: sal aleatoria diaria (global, sin RLS ni datos personales)", () => {
    // Las pruebas de abajo usan dias fijos (2020, 2031): el repositorio de prueba admite dias anteriores al de la base.
    const repo = () => createDailySaltRepository(sequelize, { allowPastDays: true });

    it("getOrCreate (modo estricto, el de produccion) rechaza un dia anterior al `now()` de la base: ni lo crea ni lo lee", async () => {
      const strict = createDailySaltRepository(sequelize);
      const [today] = (
        await migrator.query<{ day: string }>(
          `SELECT to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day, to_char((now() AT TIME ZONE 'UTC')::date - 1, 'YYYY-MM-DD') AS yesterday`,
        )
      ).rows;
      // Ayer (segun la base) esta vencido aunque el reloj de la API diga otra cosa; una sal ya existente tampoco se devuelve.
      await migrator.query(
        `INSERT INTO "DailySalt" ("day","salt") VALUES ((now() AT TIME ZONE 'UTC')::date - 1, $1) ON CONFLICT DO NOTHING`,
        ["f".repeat(64)],
      );
      const { rows } = await migrator.query<{ yesterday: string }>(
        `SELECT to_char((now() AT TIME ZONE 'UTC')::date - 1, 'YYYY-MM-DD') AS yesterday`,
      );
      await expect(strict.getOrCreate(rows[0]!.yesterday, "a".repeat(64))).rejects.toThrow(
        /vencido/,
      );
      await expect(strict.getOrCreate("2020-01-01", "a".repeat(64))).rejects.toThrow(/vencido/);
      expect(
        (await migrator.query(`SELECT 1 FROM "DailySalt" WHERE "day" = '2020-01-01'`)).rowCount,
      ).toBe(0);
      // Hoy y los dias futuros si.
      await expect(strict.getOrCreate(today!.day, "b".repeat(64))).resolves.toMatch(
        /^[0-9a-f]{64}$/,
      );
      await expect(strict.getOrCreate("2099-01-01", "c".repeat(64))).resolves.toMatch(
        /^[0-9a-f]{64}$/,
      );
    });

    it("la sal es unica por dia: la misma entre replicas (incluso concurrentes) y no cambia una vez creada", async () => {
      const [a, b] = await Promise.all([
        repo().getOrCreate("2031-05-05", "a".repeat(64)),
        repo().getOrCreate("2031-05-05", "b".repeat(64)),
      ]);
      expect(a).toBe(b);
      expect(["a".repeat(64), "b".repeat(64)]).toContain(a);
      expect(await repo().getOrCreate("2031-05-05", "c".repeat(64))).toBe(a);
    });

    it("deleteExpired conserva SOLO la sal de hoy y la de un dia borrado NO es recuperable", async () => {
      const original = await repo().getOrCreate("2020-06-01", "1".repeat(64));
      await repo().getOrCreate("2020-06-02", "2".repeat(64));
      await repo().getOrCreate("2020-06-03", "3".repeat(64));
      // "Hoy" para quien llama es 2020-06-03: se descartan 06-01 y 06-02 (D3: la sal vive 24 h).
      expect(await repo().deleteExpired("2020-06-03")).toBeGreaterThanOrEqual(2);
      const { rows } = await migrator.query<{ day: string }>(
        `SELECT "day"::text AS day FROM "DailySalt" WHERE "day" BETWEEN '2020-06-01' AND '2020-06-03' ORDER BY 1`,
      );
      expect(rows.map((r) => r.day)).toEqual(["2020-06-03"]);
      // Nada en la tabla (ni en ninguna otra) conserva la sal borrada.
      const { rows: leaked } = await migrator.query<{ n: string }>(
        `SELECT count(*) AS n FROM "DailySalt" WHERE "salt" = $1`,
        [original],
      );
      expect(Number(leaked[0]!.n)).toBe(0);
      // Pedirla otra vez crea una sal NUEVA: la de ese dia ya no se puede reconstruir.
      expect(await repo().getOrCreate("2020-06-01", "9".repeat(64))).not.toBe(original);
    });

    it("el corte lo acota now() de la BASE: un reloj adelantado no borra la sal de hoy ni la de dias futuros", async () => {
      const { rows: today } = await migrator.query<{ day: string }>(
        `SELECT to_char((now() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day`,
      );
      const dbToday = today[0]!.day;
      const kept = await repo().getOrCreate(dbToday, "4".repeat(64));
      const future = await repo().getOrCreate("2031-08-01", "5".repeat(64));
      // Un reloj de la API muy adelantado (2099) intenta "vencer" todo: solo cae lo anterior al hoy de la base.
      await repo().deleteExpired("2099-01-01");
      expect(await repo().getOrCreate(dbToday, "6".repeat(64))).toBe(kept);
      expect(await repo().getOrCreate("2031-08-01", "7".repeat(64))).toBe(future);
      const { rows } = await migrator.query<{ n: string }>(
        `SELECT count(*) AS n FROM "DailySalt" WHERE "day" < (now() AT TIME ZONE 'UTC')::date`,
      );
      expect(Number(rows[0]!.n)).toBe(0);
    });

    it("el rol app puede leer, insertar y borrar, pero no actualizar; readonly no accede; CHECKs de la sal", async () => {
      await app.query(`INSERT INTO "DailySalt" ("day","salt") VALUES ('2031-07-01', $1)`, [
        "d".repeat(64),
      ]);
      expect(
        (await app.query(`SELECT 1 FROM "DailySalt" WHERE "day" = '2031-07-01'`)).rowCount,
      ).toBe(1);
      await expectSqlState(
        app.query(`UPDATE "DailySalt" SET "salt" = $1`, ["e".repeat(64)]),
        "42501",
      );
      await expectSqlState(app.query(`TRUNCATE "DailySalt"`), "42501");
      expect((await app.query(`DELETE FROM "DailySalt" WHERE "day" = '2031-07-01'`)).rowCount).toBe(
        1,
      );
      const readonly = await pg.connect("readonly");
      try {
        await expectSqlState(readonly.query(`SELECT 1 FROM "DailySalt"`), "42501");
      } finally {
        await readonly.end();
      }
      for (const bad of ["corta", "G".repeat(64), "a".repeat(63)]) {
        await expectSqlState(
          migrator.query(`INSERT INTO "DailySalt" ("day","salt") VALUES ('2031-08-01', $1)`, [bad]),
          "23514",
        );
      }
    });

    it("no tiene tenantId ni columnas de datos personales", async () => {
      const { rows } = await migrator.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'DailySalt' ORDER BY 1`,
      );
      expect(rows.map((r) => r.column_name)).toEqual(["createdAt", "day", "salt"]);
    });
  });

  describe("guard del ORM en los modelos de metricas", () => {
    it("fuera de un contexto o sin tenantId en el where lanza; con otro tenant tambien", async () => {
      await expect(MetricEventModel.findAll({ where: { tenantId: seed.a.id } })).rejects.toThrow(
        /fuera de un contexto/,
      );
      await withTenantContext(sequelize, seed.a.id, async () => {
        for (const model of [
          MetricEventModel,
          MetricRejectionModel,
          SearchEventModel,
        ] as unknown as Array<ModelStatic<Model>>) {
          await expect(model.findAll({ where: {} })).rejects.toThrow(TenantGuardError);
          await expect(model.count()).rejects.toThrow(TenantGuardError);
          await expect(model.findAll({ where: { tenantId: seed.b.id } })).rejects.toThrow(
            TenantGuardError,
          );
        }
        await expect(
          MetricEventModel.bulkCreate([
            {
              tenantId: seed.b.id,
              day: "2026-11-11",
              eventType: "page_view",
              pageType: "home",
              section: null,
              listingId: null,
              postId: null,
              channel: null,
              platform: null,
              campaign: null,
              device: "desktop",
              locale: "es",
              country: null,
              region: null,
              visitorDayHash: HASH,
              occurredAt: new Date("2026-11-11T12:00:00Z"),
            },
          ]),
        ).rejects.toThrow(TenantGuardError);
      });
    });

    it("con el tenant correcto lee solo lo propio (sembrado) y nada del otro", async () => {
      await withTenantContext(sequelize, seed.b.id, async () => {
        const rows = await MetricRejectionModel.findAll({ where: { tenantId: seed.b.id } });
        expect(rows.every((row) => row.tenantId === seed.b.id)).toBe(true);
        const ids = rows.map((row) => row.id);
        expect(ids).toContain(seed.b.metricRejectionId);
        expect(ids).not.toContain(seed.a.metricRejectionId);
      });
    });
  });
});
