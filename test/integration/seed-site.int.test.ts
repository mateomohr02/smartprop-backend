import { TenantSiteSchema } from "@smartprop/shared";
import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultSiteConfig } from "../../src/db/seeds/data/default-site-config.js";
import { SeedSiteError, seedTenantSite } from "../../src/db/seeds/seed-site.js";
import { connectSequelize, migrateUp } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

/**
 * Script `db:seed:site` (M4-02): carga la config publicada de un tenant con el rol `migrator`. Postgres real.
 * Es la unica forma de cargar `TenantSite` hasta el editor de M9 (el rol `app` no lo escribe).
 */
describe("seedTenantSite · carga de la config publicada (desarrollo y pruebas)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let tenantId: string;

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    sequelize = connectSequelize(pg.migratorUri);
    await migrateUp(sequelize);
    const { rows } = await migrator.query<{ id: string }>(
      `INSERT INTO "Tenant" ("slug","timezone","status") VALUES ('inmo-seed','America/Argentina/Cordoba','active') RETURNING "id"`,
    );
    tenantId = rows[0]!.id;
  }, 240_000);

  afterAll(async () => {
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  const row = async () =>
    (
      await migrator.query<{
        draftConfig: unknown;
        publishedConfig: unknown;
        publishedVersion: number;
        publishedAt: Date | null;
      }>(`SELECT * FROM "TenantSite" WHERE "tenantId" = $1`, [tenantId])
    ).rows[0];
  const domain = async () =>
    (
      await migrator.query<{ domain: string | null }>(
        `SELECT "domain" FROM "Tenant" WHERE "id" = $1`,
        [tenantId],
      )
    ).rows[0]!.domain;

  it("publica la version 1 (borrador = publicada), con una config valida del contrato", async () => {
    const result = await seedTenantSite(sequelize, {
      tenantSlug: "inmo-seed",
      now: new Date("2026-11-13T12:00:00Z"),
    });
    expect(result).toEqual({ tenantId, version: 1, changed: true });
    const stored = await row();
    expect(stored?.publishedVersion).toBe(1);
    expect(stored?.publishedAt?.toISOString()).toBe("2026-11-13T12:00:00.000Z");
    expect(TenantSiteSchema.safeParse(stored?.publishedConfig).success).toBe(true);
    expect(stored?.draftConfig).toEqual(stored?.publishedConfig);
  });

  it("es idempotente: repetirlo con la misma config no cambia nada ni sube la version", async () => {
    const before = await row();
    const result = await seedTenantSite(sequelize, { tenantSlug: "inmo-seed" });
    expect(result).toEqual({ tenantId, version: 1, changed: false });
    expect(await row()).toEqual(before);
  });

  it("una config distinta publica la version siguiente", async () => {
    const result = await seedTenantSite(sequelize, {
      tenantSlug: "inmo-seed",
      config: defaultSiteConfig({ brandName: "Otra marca", locales: ["es", "pt"] }),
    });
    expect(result).toMatchObject({ version: 2, changed: true });
    expect((await row())?.publishedVersion).toBe(2);
  });

  it("fija el dominio del tenant (columna que solo cambia el superadmin) y lo deja si ya estaba", async () => {
    expect(await domain()).toBeNull();
    await seedTenantSite(sequelize, { tenantSlug: "inmo-seed", domain: "inmo-seed.example.com" });
    expect(await domain()).toBe("inmo-seed.example.com");
    await seedTenantSite(sequelize, { tenantSlug: "inmo-seed", domain: "inmo-seed.example.com" });
    expect(await domain()).toBe("inmo-seed.example.com");
  });

  it("rechaza un tenant inexistente y una config invalida sin tocar lo publicado", async () => {
    await expect(seedTenantSite(sequelize, { tenantSlug: "no-existe" })).rejects.toBeInstanceOf(
      SeedSiteError,
    );
    const before = await row();
    await expect(
      seedTenantSite(sequelize, { tenantSlug: "inmo-seed", config: { schemaVersion: 1 } }),
    ).rejects.toBeInstanceOf(SeedSiteError);
    expect(await row()).toEqual(before);
  });

  it("el rol app no puede usar este camino: la tabla solo se escribe con el rol migrator", async () => {
    const app = await pg.connect("app");
    try {
      await expect(
        app.query(`INSERT INTO "TenantSite" ("tenantId") VALUES ($1)`, [tenantId]),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.end();
    }
  });
});
