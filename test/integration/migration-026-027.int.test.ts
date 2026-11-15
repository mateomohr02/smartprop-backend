import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMigrator } from "../../src/db/migrator.js";
import { expectSqlState } from "../../test-utils/db-context.js";
import { connectSequelize, revertedDownTo } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

/**
 * Migraciones 026 (planes, suscripciones, features) y 027 (pagos y lectura puntual de `Subscription` por el id del
 * proveedor), Postgres real: forma de las tablas, CHECK del dominio, unicidad, RLS + FORCE en la misma migracion y `down`/`up`.
 */
describe("migraciones 026 y 027 · planes, suscripciones, features y pagos (Postgres real)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let tenant: string;
  let plan: string;

  const tables = ["Plan", "Subscription", "TenantFeature", "Payment"] as const;
  const exists = async (table: string): Promise<boolean> =>
    (await migrator.query(`SELECT 1 FROM pg_class WHERE relname = $1 AND relkind = 'r'`, [table]))
      .rowCount === 1;

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    sequelize = connectSequelize(pg.migratorUri);
    tenant = (
      await migrator.query<{ id: string }>(
        `INSERT INTO "Tenant" ("slug","timezone") VALUES ('m026','America/Argentina/Cordoba') RETURNING "id"`,
      )
    ).rows[0]!.id;
    plan = (
      await migrator.query<{ id: string }>(
        `INSERT INTO "Plan" ("slug","name","features","priceAmount") VALUES ('base','Base','[]',100) RETURNING "id"`,
      )
    ).rows[0]!.id;
  }, 240_000);
  afterAll(async () => {
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  const insertSubscription = (overrides: Record<string, string> = {}) => {
    const columns = {
      tenantId: `'${tenant}'`,
      planId: `'${plan}'`,
      featuresSnapshot: `'{"version":1,"planSlug":"base","features":[]}'::jsonb`,
      priceSnapshot: "100",
      ...overrides,
    };
    return migrator.query(
      `INSERT INTO "Subscription" (${Object.keys(columns)
        .map((c) => `"${c}"`)
        .join(",")}) VALUES (${Object.values(columns).join(",")})`,
    );
  };

  it("up: las cuatro tablas existen; las de tenant nacen con RLS ENABLE + FORCE; Plan es global sin tenantId", async () => {
    for (const table of tables) expect(await exists(table), table).toBe(true);
    const { rows } = await migrator.query<{ relname: string; rls: boolean; force: boolean }>(
      `SELECT relname, relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
        WHERE relname = ANY($1) AND relkind = 'r' ORDER BY 1`,
      [[...tables]],
    );
    expect(rows).toEqual([
      { relname: "Payment", rls: true, force: true },
      { relname: "Plan", rls: false, force: false },
      { relname: "Subscription", rls: true, force: true },
      { relname: "TenantFeature", rls: true, force: true },
    ]);
    const { rows: planColumns } = await migrator.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'Plan' AND column_name = 'tenantId'`,
    );
    expect(planColumns).toEqual([]);
  });

  it("CHECK del dominio: estado, moneda, monto, ciclo, id del proveedor y snapshot", async () => {
    await expectSqlState(insertSubscription({ status: "'blocked'" }), "23514");
    await expectSqlState(insertSubscription({ currency: "'USD'" }), "23514");
    await expectSqlState(insertSubscription({ priceSnapshot: "-1" }), "23514");
    await expectSqlState(insertSubscription({ priceSnapshot: "1000000001" }), "23514");
    await expectSqlState(insertSubscription({ billingCycle: "'yearly'" }), "23514");
    await expectSqlState(
      insertSubscription({ providerSubscriptionId: "'con espacio;x'" }),
      "23514",
    );
    await expectSqlState(insertSubscription({ featuresSnapshot: "'[]'::jsonb" }), "23514");
    // El cambio pendiente es un par: no puede haber uno sin el otro.
    await expectSqlState(insertSubscription({ pendingPlanId: `'${plan}'` }), "23514");
    await expectSqlState(insertSubscription({ pendingProviderSubscriptionId: "'mp-1'" }), "23514");
    // El precio del cambio pendiente lo fija el checkout: no puede faltar ni sobrar, ni ser negativo.
    await expectSqlState(
      insertSubscription({
        pendingPlanId: `'${plan}'`,
        pendingProviderSubscriptionId: "'mp-2'",
      }),
      "23514",
    );
    await expectSqlState(insertSubscription({ pendingPriceSnapshot: "100" }), "23514");
    await expectSqlState(
      insertSubscription({
        pendingPlanId: `'${plan}'`,
        pendingProviderSubscriptionId: "'mp-3'",
        pendingPriceSnapshot: "-1",
      }),
      "23514",
    );
  });

  it("una suscripcion por tenant y un id del proveedor unico (en las dos columnas)", async () => {
    await insertSubscription({ providerSubscriptionId: "'mp-sub-1'" });
    await expectSqlState(insertSubscription(), "23505");
    const other = (
      await migrator.query<{ id: string }>(
        `INSERT INTO "Tenant" ("slug","timezone") VALUES ('m026-b','America/Argentina/Cordoba') RETURNING "id"`,
      )
    ).rows[0]!.id;
    await expectSqlState(
      insertSubscription({ tenantId: `'${other}'`, providerSubscriptionId: "'mp-sub-1'" }),
      "23505",
    );
    // Lo mismo para el cambio pendiente de dos suscripciones.
    await insertSubscription({
      tenantId: `'${other}'`,
      pendingPlanId: `'${plan}'`,
      pendingProviderSubscriptionId: "'mp-pend-1'",
      pendingPriceSnapshot: "100",
    });
    const third = (
      await migrator.query<{ id: string }>(
        `INSERT INTO "Tenant" ("slug","timezone") VALUES ('m026-c','America/Argentina/Cordoba') RETURNING "id"`,
      )
    ).rows[0]!.id;
    await expectSqlState(
      insertSubscription({
        tenantId: `'${third}'`,
        pendingPlanId: `'${plan}'`,
        pendingProviderSubscriptionId: "'mp-pend-1'",
        pendingPriceSnapshot: "100",
      }),
      "23505",
    );
    // Entre las dos columnas la base no distingue: el repositorio del webhook exige EXACTAMENTE una fila y descarta el resto.
  });

  it("Payment: estado, moneda y monto acotados; el pago del proveedor es unico; FK compuesta con la suscripcion", async () => {
    const sub = (
      await migrator.query<{ id: string }>(
        `SELECT "id" FROM "Subscription" WHERE "tenantId" = $1`,
        [tenant],
      )
    ).rows[0]!.id;
    const pay = (overrides: Record<string, string> = {}) => {
      const columns = {
        tenantId: `'${tenant}'`,
        subscriptionId: `'${sub}'`,
        providerPaymentId: "'p-1'",
        status: "'approved'",
        amount: "100",
        appliedKey: "'k'",
        ...overrides,
      };
      return migrator.query(
        `INSERT INTO "Payment" (${Object.keys(columns)
          .map((c) => `"${c}"`)
          .join(",")}) VALUES (${Object.values(columns).join(",")})`,
      );
    };
    await pay();
    await expectSqlState(pay(), "23505");
    await expectSqlState(pay({ providerPaymentId: "'p-2'", status: "'paid'" }), "23514");
    await expectSqlState(pay({ providerPaymentId: "'p-3'", currency: "'USD'" }), "23514");
    await expectSqlState(pay({ providerPaymentId: "'p-4'", amount: "-5" }), "23514");
    await expectSqlState(pay({ providerPaymentId: "'p;5'" }), "23514");
    await expectSqlState(pay({ providerPaymentId: "'p-6'", appliedKey: "''" }), "23514");
    // Un pago de otro tenant colgado de esta suscripcion: la FK compuesta lo frena.
    const other = (
      await migrator.query<{ id: string }>(`SELECT "id" FROM "Tenant" WHERE "slug" = 'm026-b'`)
    ).rows[0]!.id;
    await expectSqlState(pay({ providerPaymentId: "'p-7'", tenantId: `'${other}'` }), "23503");
  });

  it("TenantFeature: PK por (tenant, clave), claves y origen del dominio, config objeto", async () => {
    const add = (key: string, source = "custom", config = "{}") =>
      migrator.query(
        `INSERT INTO "TenantFeature" ("tenantId","featureKey","source","config") VALUES ($1,$2,$3,$4::jsonb)`,
        [tenant, key, source, config],
      );
    await add("metrics.segmented");
    await expectSqlState(add("metrics.segmented"), "23505");
    await expectSqlState(add("no.existe"), "23514");
    await expectSqlState(add("blog", "magia"), "23514");
    await expectSqlState(add("i18n", "addon", "[]"), "23514");
  });

  it("la politica de lectura puntual de system existe en Subscription (D24) y no hay ninguna en Payment ni TenantFeature", async () => {
    const { rows } = await migrator.query<{ tablename: string; policyname: string }>(
      `SELECT tablename, policyname FROM pg_policies
        WHERE schemaname = 'public' AND qual ~* 'system' ORDER BY 1, 2`,
    );
    expect(
      rows.filter((row) => ["Subscription", "Payment", "TenantFeature"].includes(row.tablename)),
    ).toEqual([{ tablename: "Subscription", policyname: "system_provider_lookup" }]);
  });

  it("down revierte 027 y 026 (tablas y politica) y up las vuelve a crear", async () => {
    const migratorApi = createMigrator(sequelize);
    expect(
      (
        await migratorApi.down({ step: revertedDownTo("026-plans-subscriptions-features").length })
      ).map((m) => m.name),
    ).toEqual(revertedDownTo("026-plans-subscriptions-features"));
    for (const table of tables) expect(await exists(table), table).toBe(false);
    await migratorApi.up();
    for (const table of tables) expect(await exists(table), table).toBe(true);
  });
});
