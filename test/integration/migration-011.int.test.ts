import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMigrator } from "../../src/db/migrator.js";
import { expectSqlState } from "../../test-utils/db-context.js";
import { connectSequelize, MIGRATIONS_AFTER_017 } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

describe("migracion 011 · titular unico, paso TOTP y marca de 2FA de la sesion (Postgres real)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let tenantA: string;
  let tenantB: string;

  const columns = async (): Promise<string[]> =>
    (
      await migrator.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE (table_name = 'User' AND column_name = 'totpLastStep')
            OR (table_name = 'RefreshToken' AND column_name = 'mfaVerifiedAt')
         ORDER BY 1, 2`,
      )
    ).rows.map((row) => `${row.table_name}.${row.column_name}`);
  const ownerIndex = async (): Promise<string[]> =>
    (
      await migrator.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'User_tenantId_owner_key'`,
      )
    ).rows.map((row) => row.indexdef);
  const insertUser = (tenantId: string | null, role: string, email: string) =>
    migrator.query<{ id: string }>(
      `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash","totpSecretEnc")
       VALUES ($1,$2,$3,$3,'N','h', CASE WHEN $2 = 'superadmin' THEN 'enc:totp' END) RETURNING "id"`,
      [tenantId, role, email],
    );

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    sequelize = connectSequelize(pg.migratorUri);
    const insert = (slug: string) =>
      migrator.query<{ id: string }>(
        `INSERT INTO "Tenant" ("slug","timezone") VALUES ($1,'America/Argentina/Cordoba') RETURNING "id"`,
        [slug],
      );
    tenantA = (await insert("m011-a")).rows[0]!.id;
    tenantB = (await insert("m011-b")).rows[0]!.id;
  });

  afterAll(async () => {
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  it("up: agrega las dos columnas (nulas) y el indice unico parcial de titular", async () => {
    expect(await columns()).toEqual(["RefreshToken.mfaVerifiedAt", "User.totpLastStep"]);
    const [definition] = await ownerIndex();
    expect(definition).toMatch(/UNIQUE INDEX/);
    expect(definition).toMatch(/\("tenantId"\)/);
    expect(definition).toMatch(/WHERE \(role = 'owner'/);
    const { rows } = await migrator.query<{ is_nullable: string; column_default: string | null }>(
      `SELECT is_nullable, column_default FROM information_schema.columns
       WHERE column_name IN ('totpLastStep','mfaVerifiedAt')`,
    );
    for (const row of rows) expect(row).toEqual({ is_nullable: "YES", column_default: null });
  });

  it("un tenant admite un solo titular; otro tenant tiene el suyo; admin y agent no tienen tope", async () => {
    await insertUser(tenantA, "owner", "a-owner@example.com");
    await insertUser(tenantB, "owner", "b-owner@example.com");
    await insertUser(tenantA, "admin", "a-admin1@example.com");
    await insertUser(tenantA, "admin", "a-admin2@example.com");
    await insertUser(tenantA, "agent", "a-agent1@example.com");
    await expectSqlState(insertUser(tenantA, "owner", "a-owner2@example.com"), "23505");
    // El superadmin (sin tenant) no entra en el indice: `NULL` nunca choca.
    await insertUser(null, "superadmin", "root1@example.com");
  });

  it("`down` quita columnas e indice; `up` los restaura y marca las sesiones de superadmin existentes", async () => {
    const api = createMigrator(sequelize);
    // La 017 (TenantSite), la 016, la 015 (inventario), la 014 y la 013 (catalogos) van encima de la 011: se revierten primero.
    const reverted = await api.down({ step: 6 + MIGRATIONS_AFTER_017.length });
    expect(reverted.map((m) => m.name)).toEqual([
      ...[...MIGRATIONS_AFTER_017].reverse(),
      "017-tenant-site",
      "016-property-media-unique",
      "015-inventory",
      "014-catalog-alias-names",
      "013-catalog",
      "011-auth-hardening",
    ]);
    expect(await columns()).toEqual([]);
    expect(await ownerIndex()).toEqual([]);
    // Sin el indice, la base admite dos titulares (lo que la 011 corrige).
    const dupId = (await insertUser(tenantB, "owner", "b-owner-dup@example.com")).rows[0]!.id;

    // Sesiones previas a la 011: una de superadmin (todas nacieron de login/2fa) y una de tenant.
    const root = (await insertUser(null, "superadmin", "root2@example.com")).rows[0]!.id;
    const agent = (await insertUser(tenantA, "agent", "a-agent2@example.com")).rows[0]!.id;
    await migrator.query(
      `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt","createdAt")
       VALUES ($1,NULL,'rt-root',gen_random_uuid(), now() + interval '1 day', '2026-01-01T00:00:00Z'),
              ($2,$3,'rt-agent',gen_random_uuid(), now() + interval '1 day', '2026-01-01T00:00:00Z')`,
      [root, agent, tenantA],
    );
    // Con un titular duplicado el `up` falla ruidosamente (no se corrompe en silencio)...
    const failure = await api.up().then(
      () => null,
      (error: unknown) => error as Error,
    );
    expect(failure, "el up debe fallar con titulares duplicados").not.toBeNull();
    const message = failure!.message;
    // Mensaje claro, con SOLO el id del tenant que tiene el problema: ni otros tenants, ni usuarios, ni emails.
    expect(message).toMatch(/mas de un titular/);
    expect(message).toContain(tenantB);
    expect(message).not.toContain(tenantA);
    expect(message).not.toContain(dupId);
    expect(message).not.toMatch(/@example\.com/);
    // Y no dejo nada a medias: ni columnas ni indice.
    expect(await columns()).toEqual([]);
    expect(await ownerIndex()).toEqual([]);
    // ...se corrige el dato y vuelve a subir.
    await migrator.query(`DELETE FROM "User" WHERE "emailNorm" = 'b-owner-dup@example.com'`);
    const applied = await api.up();
    expect(applied.map((m) => m.name)).toEqual([
      "011-auth-hardening",
      "013-catalog",
      "014-catalog-alias-names",
      "015-inventory",
      "016-property-media-unique",
      "017-tenant-site",
      ...MIGRATIONS_AFTER_017,
    ]);
    expect(await columns()).toEqual(["RefreshToken.mfaVerifiedAt", "User.totpLastStep"]);
    expect(await ownerIndex()).toHaveLength(1);

    const { rows } = await migrator.query<{ tokenHash: string; mfaVerifiedAt: Date | null }>(
      `SELECT "tokenHash","mfaVerifiedAt" FROM "RefreshToken" WHERE "tokenHash" IN ('rt-root','rt-agent')`,
    );
    const byHash = Object.fromEntries(rows.map((row) => [row.tokenHash, row.mfaVerifiedAt]));
    expect(byHash["rt-root"]?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(byHash["rt-agent"]).toBeNull();
  });
});
