import { METRIC_EVENT_TYPES } from "@smartprop/shared";
import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMigrator } from "../../src/db/migrator.js";
import { expectSqlState } from "../../test-utils/db-context.js";
import { connectSequelize, revertedDownTo } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

const NAME = "053-financing-visits-impressions";

/**
 * Migracion 053 (D32 financiacion, D33 visitas, D34 apariciones), Postgres real. Expand: no rompe lo que ya existe. Se
 * revierte hasta el estado anterior (052), se siembran datos con el esquema VIEJO y se reaplica: los dias ya resumidos
 * quedan con `visits = count` (D33.3), los eventos viejos con `entry` nulo (= entrada) y las publicaciones sin financiacion.
 */
describe("migracion 053 · financiacion, visitas y apariciones (Postgres real)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let tenant: string;

  const exists = async (table: string): Promise<boolean> =>
    (await migrator.query(`SELECT 1 FROM pg_class WHERE relname = $1 AND relkind = 'r'`, [table]))
      .rowCount === 1;
  const hasColumn = async (table: string, column: string): Promise<boolean> =>
    (
      await migrator.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`,
        [table, column],
      )
    ).rowCount === 1;

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    sequelize = connectSequelize(pg.migratorUri);
    tenant = (
      await migrator.query<{ id: string }>(
        `INSERT INTO "Tenant" ("slug","timezone") VALUES ('m053','America/Argentina/Cordoba') RETURNING "id"`,
      )
    ).rows[0]!.id;
  }, 240_000);
  afterAll(async () => {
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  it("up: columnas nuevas con sus valores por defecto y la tabla de apariciones con RLS ENABLE + FORCE", async () => {
    expect(await hasColumn("Listing", "financingAvailable")).toBe(true);
    expect(await hasColumn("Listing", "financingDetail")).toBe(true);
    expect(await hasColumn("MetricEvent", "entry")).toBe(true);
    expect(await hasColumn("MetricSummary", "visits")).toBe(true);
    const { rows } = await migrator.query<{
      column_name: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'Listing' AND column_name IN ('financingAvailable','financingDetail') ORDER BY 1`,
    );
    expect(rows).toEqual([
      { column_name: "financingAvailable", is_nullable: "NO", column_default: "false" },
      { column_name: "financingDetail", is_nullable: "YES", column_default: null },
    ]);
    const rls = await migrator.query<{ rls: boolean; force: boolean }>(
      `SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
        WHERE relname = 'ListingImpressionDay' AND relkind = 'r'`,
    );
    expect(rls.rows).toEqual([{ rls: true, force: true }]);
    const policies = await migrator.query<{ policyname: string }>(
      `SELECT policyname FROM pg_policies WHERE tablename = 'ListingImpressionDay'`,
    );
    expect(policies.rows.map((p) => p.policyname)).toEqual(["tenant_isolation"]);
  });

  it("ListingImpressionDay: privilegios de app (SELECT, INSERT, UPDATE), sin DELETE; PK que empieza por tenantId", async () => {
    const privileges = await migrator.query<{ privilege_type: string }>(
      `SELECT privilege_type FROM information_schema.role_table_grants
        WHERE table_name = 'ListingImpressionDay' AND grantee = 'app' ORDER BY 1`,
    );
    expect(privileges.rows.map((r) => r.privilege_type)).toEqual(["INSERT", "SELECT", "UPDATE"]);
    const pk = await migrator.query<{ columns: string }>(
      `SELECT string_agg(a.attname, ',' ORDER BY k.ord) AS columns
         FROM pg_index i
         JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
        WHERE i.indrelid = '"ListingImpressionDay"'::regclass AND i.indisprimary`,
    );
    expect(pk.rows[0]!.columns).toBe("tenantId,listingId,day");
  });

  it("CHECK: el conteo es positivo; visits no supera count y solo existe en page_view; entry solo en page_view", async () => {
    await expectSqlState(
      migrator.query(
        `INSERT INTO "ListingImpressionDay" ("tenantId","listingId","day","count")
         VALUES ($1, gen_random_uuid(), CURRENT_DATE, 1)`,
        [tenant],
      ),
      "23503", // la publicacion tiene que existir (FK compuesta)
    );
    await expectSqlState(
      migrator.query(
        `INSERT INTO "MetricSummary" ("tenantId","day","eventType","count","uniqueVisitors","entries","visits")
         VALUES ($1, CURRENT_DATE, 'page_view', 2, 1, 0, 3)`,
        [tenant],
      ),
      "23514",
    );
    await expectSqlState(
      migrator.query(
        `INSERT INTO "MetricSummary" ("tenantId","day","eventType","count","uniqueVisitors","entries","visits")
         VALUES ($1, CURRENT_DATE, 'property_view', 2, 1, 0, 1)`,
        [tenant],
      ),
      "23514",
    );
    await expectSqlState(
      migrator.query(
        `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","pageType","device","locale","visitorDayHash",
           "occurredAt","entry")
         VALUES (gen_random_uuid(), $1, (now() AT TIME ZONE 'UTC')::date, 'property_view', 'listing', 'mobile',
                 'es', repeat('a', 64), now(), true)`,
        [tenant],
      ),
      "23514",
    );
  });

  it("search_impression es un tipo de evento valido en el CHECK de MetricEvent y de MetricSummary", async () => {
    const { rows } = await migrator.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname IN ('MetricEvent_eventType_check','MetricSummary_eventType_check')
          AND conrelid IN ('"MetricEvent"'::regclass, '"MetricSummary"'::regclass) ORDER BY conname`,
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.def).toContain("search_impression");
  });

  it("expand: revierte a 052, siembra con el esquema VIEJO y al reaplicar nada se rompe (visits = count en page_view)", async () => {
    const migratorApi = createMigrator(sequelize);
    const steps = revertedDownTo(NAME);
    expect((await migratorApi.down({ step: steps.length })).map((m) => m.name)).toEqual(steps);
    expect(await exists("ListingImpressionDay")).toBe(false);
    expect(await hasColumn("MetricSummary", "visits")).toBe(false);
    expect(await hasColumn("MetricEvent", "entry")).toBe(false);
    expect(await hasColumn("Listing", "financingAvailable")).toBe(false);

    // Una base migrada ANTES de D34: sus CHECK de tipo de evento no conocen `search_impression` (la 053 los reemplaza).
    const oldTypes = METRIC_EVENT_TYPES.filter((type) => type !== "search_impression")
      .map((type) => `'${type}'`)
      .join(",");
    await migrator.query(
      `ALTER TABLE "MetricEvent" DROP CONSTRAINT "MetricEvent_eventType_check";
       ALTER TABLE "MetricEvent" ADD CONSTRAINT "MetricEvent_eventType_check" CHECK ("eventType" IN (${oldTypes}));
       ALTER TABLE "MetricSummary" DROP CONSTRAINT "MetricSummary_eventType_check";
       ALTER TABLE "MetricSummary" ADD CONSTRAINT "MetricSummary_eventType_check" CHECK ("eventType" IN (${oldTypes}));`,
    );
    await migrator.query(
      `INSERT INTO "MetricSummary" ("tenantId","day","eventType","pageType","count","uniqueVisitors","entries")
       VALUES ($1,'2026-11-10','page_view','home',10,6,4),
              ($1,'2026-11-10','page_view','listing',5,3,0),
              ($1,'2026-11-10','whatsapp_click','home',3,2,0)`,
      [tenant],
    );
    await migrator.query(
      `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","pageType","device","locale","visitorDayHash",
         "occurredAt")
       VALUES (gen_random_uuid(), $1, (now() AT TIME ZONE 'UTC')::date, 'page_view', 'home', 'mobile', 'es',
               repeat('b', 64), now())`,
      [tenant],
    );

    await migratorApi.up();
    const summary = await migrator.query<{ pageType: string; eventType: string; visits: number }>(
      `SELECT "eventType","pageType","visits" FROM "MetricSummary" WHERE "tenantId" = $1
        ORDER BY "eventType","pageType"`,
      [tenant],
    );
    expect(summary.rows).toEqual([
      { eventType: "page_view", pageType: "home", visits: 10 },
      { eventType: "page_view", pageType: "listing", visits: 5 },
      { eventType: "whatsapp_click", pageType: "home", visits: 0 },
    ]);
    const events = await migrator.query<{ entry: boolean | null }>(
      `SELECT "entry" FROM "MetricEvent" WHERE "tenantId" = $1`,
      [tenant],
    );
    expect(events.rows).toEqual([{ entry: null }]);
    expect(await exists("ListingImpressionDay")).toBe(true);
    const checks = await migrator.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname IN ('MetricEvent_eventType_check','MetricSummary_eventType_check')
          AND conrelid IN ('"MetricEvent"'::regclass, '"MetricSummary"'::regclass)`,
    );
    expect(checks.rows).toHaveLength(2);
    for (const check of checks.rows) expect(check.def).toContain("search_impression");
  });
});
