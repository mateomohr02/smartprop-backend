import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMigrator } from "../../src/db/migrator.js";
import { expectSqlState } from "../../test-utils/db-context.js";
import { connectSequelize, MIGRATIONS_AFTER_017 } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

describe("migracion 009 · User.name, Invitation.name y unicidad de ErrorLog (Postgres real)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let tenantA: string;
  let tenantB: string;

  const insertUser = (name: string | null, email: string) =>
    migrator.query(
      `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
       VALUES ($1,'agent',$2,$2,$3,'h')`,
      [tenantA, email, name],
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
    tenantA = (await insert("nombre-a")).rows[0]!.id;
    tenantB = (await insert("nombre-b")).rows[0]!.id;
  });

  afterAll(async () => {
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  describe("name", () => {
    it("User.name: obligatorio, de 1 a 120 caracteres, sin default", async () => {
      await insertUser("a", "n1@example.com");
      await insertUser("x".repeat(120), "n2@example.com");
      for (const bad of ["", "x".repeat(121)]) {
        await expectSqlState(insertUser(bad, `bad${bad.length}@example.com`), "23514");
      }
      await expectSqlState(insertUser(null, "nulo@example.com"), "23502");
      const { rows } = await migrator.query<{ column_default: string | null; is_nullable: string }>(
        `SELECT column_default, is_nullable FROM information_schema.columns
         WHERE table_name IN ('User','Invitation') AND column_name = 'name'`,
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row).toEqual({ column_default: null, is_nullable: "NO" });
    });

    it("Invitation.name: obligatorio, de 1 a 120 caracteres", async () => {
      const insert = (name: string | null, hash: string) =>
        migrator.query(
          `INSERT INTO "Invitation" ("tenantId","emailNorm","name","role","tokenHash","expiresAt")
           VALUES ($1,'inv@example.com',$2,'agent',$3, now() + interval '7 days')`,
          [tenantA, name, hash],
        );
      await insert("Persona", "h1");
      await expectSqlState(insert("", "h2"), "23514");
      await expectSqlState(insert("x".repeat(121), "h3"), "23514");
      await expectSqlState(insert(null, "h4"), "23502");
    });
  });

  describe("ErrorLog unico por (tenantId, fingerprint) con NULLS NOT DISTINCT", () => {
    const insert = (fingerprint: string, tenantId: string | null) =>
      migrator.query(
        `INSERT INTO "ErrorLog" ("fingerprint","source","errorType","message","tenantId")
         VALUES ($1,'api','Error','m',$2)`,
        [fingerprint, tenantId],
      );

    it("el mismo fingerprint puede existir en tenants distintos", async () => {
      await insert("fp-comun", tenantA);
      await insert("fp-comun", tenantB);
    });

    it("no se repite dentro del mismo tenant ni entre filas sin tenant", async () => {
      await expectSqlState(insert("fp-comun", tenantA), "23505");
      await insert("fp-global", null);
      await expectSqlState(insert("fp-global", null), "23505");
    });

    it("el unico global anterior ya no existe y el nuevo empieza por tenantId", async () => {
      const { rows } = await migrator.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint WHERE conrelid = '"ErrorLog"'::regclass AND contype = 'u'`,
      );
      expect(rows.map((row) => row.conname)).toEqual(["ErrorLog_tenantId_fingerprint_key"]);
    });
  });

  describe("down y backfill", () => {
    it("`down` de 009 quita name y restaura el unico global; `up` rellena name desde el email", async () => {
      await migrator.query(`DELETE FROM "ErrorLog"`);
      const migratorApi = createMigrator(sequelize);
      // La 017, la 016, la 015, la 014, la 013, la 011 y la 010 se revierten primero; esta prueba solo ejercita la 009.
      const reverted = await migratorApi.down({ step: 8 + MIGRATIONS_AFTER_017.length });
      expect(reverted.map((m) => m.name)).toEqual([
        ...[...MIGRATIONS_AFTER_017].reverse(),
        "017-tenant-site",
        "016-property-media-unique",
        "015-inventory",
        "014-catalog-alias-names",
        "013-catalog",
        "011-auth-hardening",
        "010-system-worker-policies",
        "009-user-name-and-error-fingerprint",
      ]);
      const { rows: columns } = await migrator.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name IN ('User','Invitation') AND column_name = 'name'`,
      );
      expect(columns).toHaveLength(0);
      const { rows: uniques } = await migrator.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint WHERE conrelid = '"ErrorLog"'::regclass AND contype = 'u'`,
      );
      expect(uniques.map((row) => row.conname)).toEqual(["ErrorLog_fingerprint_key"]);

      // Filas existentes sin name: el `up` las rellena con la parte local del email (recortada a 120).
      await migrator.query(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","passwordHash")
         VALUES ($1,'agent','sin.nombre@example.com','sin.nombre@example.com','h'),
                ($1,'agent','${"p".repeat(150)}@example.com','${"p".repeat(150)}@example.com','h')`,
        [tenantB],
      );
      await migrator.query(
        `INSERT INTO "Invitation" ("tenantId","emailNorm","role","tokenHash","expiresAt")
         VALUES ($1,'invitada@example.com','agent','old-inv', now() + interval '7 days')`,
        [tenantB],
      );
      await migratorApi.up();
      const { rows } = await migrator.query<{ name: string }>(
        `SELECT "name" FROM "User" WHERE "tenantId" = $1 ORDER BY "email"`,
        [tenantB],
      );
      expect(rows.map((row) => row.name).sort()).toEqual(["p".repeat(120), "sin.nombre"].sort());
      const { rows: inv } = await migrator.query<{ name: string }>(
        `SELECT "name" FROM "Invitation" WHERE "tokenHash" = 'old-inv'`,
      );
      expect(inv[0]?.name).toBe("invitada");
    });
  });
});
