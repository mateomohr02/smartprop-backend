import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMigrator } from "../../src/db/migrator.js";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import { connectSequelize, migrationsFrom, revertedDownTo } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

/**
 * Migracion 022 · remitente de los emails del tenant (M5-03; D17, RT-09, L03): `emailFromAddress`, `emailFromName`,
 * `emailReplyTo` y `emailDomainStatus` en `Tenant`. CHECKs contra la inyeccion de cabeceras, un dominio verificado exige
 * remitente, y solo el superadmin escribe estas columnas (el trigger `tenant_protect_columns` las protege por defecto).
 */
describe("migracion 022 · remitente de emails en Tenant (Postgres real)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let app: Client;
  let sequelize: Sequelize;
  let tenantA: string;
  let tenantB: string;

  const newTenant = async (slug: string): Promise<string> =>
    (
      await migrator.query<{ id: string }>(
        `INSERT INTO "Tenant" ("slug","timezone") VALUES ($1,'America/Argentina/Cordoba') RETURNING "id"`,
        [slug],
      )
    ).rows[0]!.id;

  /** UPDATE como superadmin (el unico rol que escribe estas columnas), en una transaccion que termina en ROLLBACK. */
  const asSuperadmin = <T>(fn: (client: Client) => Promise<T>): Promise<T> =>
    inContext(app, { role: "superadmin" }, fn);

  async function violates(sql: string, params: unknown[], constraint: string): Promise<void> {
    let error: { code?: string; constraint?: string; message?: string } | null = null;
    try {
      await asSuperadmin((client) => client.query(sql, params));
    } catch (caught) {
      error = caught as { code?: string; constraint?: string; message?: string };
    }
    expect(error, `se esperaba el CHECK ${constraint}`).not.toBeNull();
    expect(error?.code, error?.message).toBe("23514");
    expect(error?.constraint, error?.message).toBe(constraint);
  }

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    sequelize = connectSequelize(pg.migratorUri);
    tenantA = await newTenant("mail-a");
    tenantB = await newTenant("mail-b");
  });

  afterAll(async () => {
    await app?.end();
    await migrator?.end();
    await sequelize?.close();
    await pg?.stop();
  });

  it("las columnas nacen vacias y el dominio, sin verificar", async () => {
    const { rows } = await migrator.query(
      `SELECT "emailFromAddress","emailFromName","emailReplyTo","emailDomainStatus" FROM "Tenant" WHERE "id" = $1`,
      [tenantA],
    );
    expect(rows[0]).toEqual({
      emailFromAddress: null,
      emailFromName: null,
      emailReplyTo: null,
      emailDomainStatus: "unverified",
    });
  });

  describe("CHECK", () => {
    const set = (column: string, value: string | null): [string, unknown[]] => [
      `UPDATE "Tenant" SET "${column}" = $2 WHERE "id" = $1`,
      [tenantA, value],
    ];

    it("acepta un remitente, nombre y reply-to validos", async () => {
      await asSuperadmin(async (client) => {
        await client.query(
          `UPDATE "Tenant" SET "emailFromAddress" = 'consultas@mohr.example.com', "emailFromName" = 'Inmobiliaria Mohr',
                  "emailReplyTo" = 'hola@mohr.example.com', "emailDomainStatus" = 'verified' WHERE "id" = $1`,
          [tenantA],
        );
      });
    });

    it.each([
      "sin-arroba",
      "a b@mohr.example.com",
      "Mohr <a@mohr.example.com>",
      'a"b@mohr.example.com',
      "a@b",
      "a@mohr.example.com\r\nBcc: x@y.z",
      "a@b.co,c@d.co",
      "a\\b@mohr.example.com",
    ])("rechaza una direccion remitente invalida: %j", async (value) => {
      await violates(...set("emailFromAddress", value), "Tenant_emailFromAddress_check");
    });

    it("rechaza un reply-to invalido", async () => {
      await violates(...set("emailReplyTo", "no es un email"), "Tenant_emailReplyTo_check");
    });

    it.each(['Mohr "x"', "Mohr <x>", "Mohr\r\nBcc: x", "", "   ", "x".repeat(121)])(
      "rechaza un nombre visible invalido: %j",
      async (value) => {
        await violates(...set("emailFromName", value), "Tenant_emailFromName_check");
      },
    );

    it("rechaza un estado desconocido y un dominio verificado sin remitente", async () => {
      await violates(...set("emailDomainStatus", "otro"), "Tenant_emailDomainStatus_check");
      await violates(
        `UPDATE "Tenant" SET "emailDomainStatus" = 'verified' WHERE "id" = $1`,
        [tenantB],
        "Tenant_emailVerified_needs_from_check",
      );
    });
  });

  describe("quien puede escribirlas (tenant_protect_columns) y leerlas (RLS)", () => {
    const UPDATE = `UPDATE "Tenant" SET "emailFromAddress" = 'x@mohr.example.com' WHERE "id" = $1`;

    it("el rol del tenant NO puede modificarlas (42501), ni siquiera en su propio Tenant", async () => {
      await expectSqlState(
        inContext(app, { tenantId: tenantA }, (client) => client.query(UPDATE, [tenantA])),
        "42501",
      );
    });

    it("`system` tampoco (solo toca `status` y `updatedAt`)", async () => {
      await expectSqlState(
        inContext(app, { role: "system" }, (client) => client.query(UPDATE, [tenantA])),
        "42501",
      );
    });

    it("el superadmin si las modifica", async () => {
      const rowCount = await asSuperadmin(async (client) => {
        const result = await client.query(UPDATE, [tenantA]);
        return result.rowCount;
      });
      expect(rowCount).toBe(1);
    });

    it("el rol del tenant las LEE en su propio Tenant y no ve las de otro (RLS)", async () => {
      await migrator.query("BEGIN");
      await migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await migrator.query(
        `UPDATE "Tenant" SET "emailFromAddress" = 'consultas@mohr.example.com', "emailDomainStatus" = 'verified' WHERE "id" = $1`,
        [tenantA],
      );
      await migrator.query("COMMIT");
      const own = await inContext(app, { tenantId: tenantA }, (client) =>
        client.query(`SELECT "id","emailFromAddress","emailDomainStatus" FROM "Tenant"`),
      );
      expect(own.rows).toEqual([
        {
          id: tenantA,
          emailFromAddress: "consultas@mohr.example.com",
          emailDomainStatus: "verified",
        },
      ]);
      const other = await inContext(app, { tenantId: tenantB }, (client) =>
        client.query(`SELECT "id","emailFromAddress" FROM "Tenant"`),
      );
      expect(other.rows).toEqual([{ id: tenantB, emailFromAddress: null }]);
    });
  });

  it("down quita las 4 columnas y up las restaura (sin tocar lo posterior)", async () => {
    const api = createMigrator(sequelize);
    const toRevert = revertedDownTo("022-tenant-email-sender");
    const reverted = await api.down({ step: toRevert.length });
    expect(reverted.map((m) => m.name)).toEqual(toRevert);
    const { rows } = await migrator.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'Tenant' AND column_name LIKE 'email%'`,
    );
    expect(rows).toEqual([]);
    const applied = await api.up();
    expect(applied.map((m) => m.name)).toEqual(migrationsFrom("022-tenant-email-sender"));
    const again = await migrator.query(`SELECT "emailDomainStatus" FROM "Tenant" WHERE "id" = $1`, [
      tenantA,
    ]);
    expect(again.rows[0]).toEqual({ emailDomainStatus: "unverified" });
  });
});
