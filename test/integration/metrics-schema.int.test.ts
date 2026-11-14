import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import type { Model, ModelStatic, Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initModels } from "../../src/db/models/index.js";
import { MetricEventModel } from "../../src/db/models/metric-event.model.js";
import { MetricRejectionModel } from "../../src/db/models/metric-rejection.model.js";
import { SearchEventModel } from "../../src/db/models/search-event.model.js";
import { TenantGuardError } from "../../src/db/tenant-guard.js";
import { FakeClock } from "../../src/shared/clock/index.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import {
  createPgPartitionAdmin,
  ensureMetricPartitions,
} from "../../src/worker/jobs/ensure-metric-partitions.js";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

const HASH = "a".repeat(64);

/**
 * Esquema de metricas (migraciones 020 y 021): particiones diarias de `MetricEvent` con RLS propio, CHECKs,
 * append-only, `MetricRejection` (una fila por tenant, dia y motivo, capa atada al motivo) y `SearchEvent`.
 * Mas el job `metrics-partitions` contra un Postgres real (el rol `app` NO puede crear tablas).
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
        { admin: createPgPartitionAdmin(pg.migratorUri) },
        clock,
      );
      // La migracion ya las creo todas: el job no tiene nada que hacer.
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
        ensureMetricPartitions({ admin: createPgPartitionAdmin(pg.migratorUri) }, clock),
        ensureMetricPartitions({ admin: createPgPartitionAdmin(pg.migratorUri) }, clock),
      ]);
      expect(results.some((r) => r.status === "fulfilled")).toBe(true);
      // Una pasada posterior converge: todas existen.
      const again = await ensureMetricPartitions(
        { admin: createPgPartitionAdmin(pg.migratorUri) },
        clock,
      );
      expect(again.created).toEqual([]);
    });
  });

  describe("MetricEvent: append-only, RLS y CHECKs", () => {
    it("el rol app inserta y lee, pero no actualiza ni borra (ni vacia) los eventos", async () => {
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const { sql, values } = insertEvent(seed.a.id);
        await c.query(sql, values);
        expect(await countRows(c, "MetricEvent", `"tenantId" = '${seed.a.id}'`)).toBeGreaterThan(0);
      });
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(`UPDATE "MetricEvent" SET "locale" = 'pt'`), "42501"),
      );
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(`DELETE FROM "MetricEvent"`), "42501"),
      );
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
        campaign: "verano",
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
      const insert = (reason: string, layer: number | null, count = 1, day = "2026-11-20") =>
        migrator.query(
          `INSERT INTO "MetricRejection" ("tenantId","day","reason","layer","count") VALUES ($1,$2,$3,$4,$5)`,
          [seed.a.id, day, reason, layer, count],
        );
      await insert("bot_user_agent", 3);
      await expectSqlState(insert("bot_user_agent", 3), "23505");
      await insert("bot_user_agent", 3, 1, "2026-11-21");
      await expectSqlState(insert("spam_referrer", 3, 1, "2026-11-22"), "23514");
      await expectSqlState(insert("duplicate", 4, 1, "2026-11-22"), "23514");
      await expectSqlState(insert("invalid_payload", null, -1, "2026-11-22"), "23514");
      await expectSqlState(insert("inventado", null, 1, "2026-11-22"), "23514");
      await insert("visitor_rate_exceeded", 4, 5, "2026-11-22");
      await insert("duplicate", null, 1, "2026-11-22");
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
