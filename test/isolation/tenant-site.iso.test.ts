import { afterAll, describe, expect, it } from "vitest";
import { TenantSiteModel } from "../../src/db/models/index.js";
import { TenantGuardError } from "../../src/db/tenant-guard.js";
import { MODEL_REGISTRY, type ModelRegistration } from "../../src/db/tenant-models.js";
import { withSuperadminContext, withTenantContext } from "../../src/shared/tenancy/index.js";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import { startIsolationWorld } from "../../test-utils/isolation-world.js";

/**
 * TENANT SITE (M4-02, M9-02) · SEC-10, SEC-11, SEC-12. `TenantSite` es una tabla de tenant con RLS + FORCE. Un contexto de
 * tenant solo la LEE (politica `tenant_isolation_select`); la ESCRIBE solo el superadmin (editor del sitio, D1.7, migracion
 * 031): `INSERT` y `UPDATE`, nunca `DELETE`. `system` no la ve. La cobertura de las rutas que la leen esta en
 * `cases/public-cases.ts` y la de las rutas del editor en `cases/admin-cases.ts`; aca se prueba la tabla y el guard del ORM.
 */
const world = await startIsolationWorld();
const { seed, appClient } = world;

afterAll(async () => {
  await world.stop();
});

describe("TenantSite · registro, RLS y privilegios", () => {
  it("esta registrada como tabla de tenant (el superadmin lee, inserta y actualiza; app sin DELETE) y con RLS + FORCE", async () => {
    const entry = (MODEL_REGISTRY as Record<string, ModelRegistration>).TenantSite;
    expect(entry).toMatchObject({
      scope: "tenant-column",
      superadminRead: true,
      superadminWrite: { insert: true, update: true },
      appPrivileges: ["SELECT", "INSERT", "UPDATE"],
    });
    const { rows } = await world.migrator.query<{ rls: boolean; force: boolean }>(
      `SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
       WHERE relname = 'TenantSite' AND relkind = 'r'`,
    );
    expect(rows[0]).toEqual({ rls: true, force: true });
  });

  it("SEC-10 · sin app.tenant_id devuelve 0 filas aunque haya datos", async () => {
    expect(await countRows(world.migrator, "TenantSite")).toBe(2);
    await inContext(appClient, null, async (client) => {
      expect(await countRows(client, "TenantSite")).toBe(0);
    });
  });

  it("SEC-12 · un tenant ve solo su fila; la de otro tenant no existe para el", async () => {
    await inContext(appClient, { tenantId: seed.a.id }, async (client) => {
      const { rows } = await client.query<{ tenantId: string }>(
        `SELECT "tenantId" FROM "TenantSite"`,
      );
      expect(rows.map((row) => row.tenantId)).toEqual([seed.a.id]);
      const other = await client.query(`SELECT 1 FROM "TenantSite" WHERE "tenantId" = $1`, [
        seed.b.id,
      ]);
      expect(other.rowCount).toBe(0);
    });
  });

  it("SEC-11 · el superadmin la lee entera y la edita (UPDATE) pero no la borra; system no la ve", async () => {
    await inContext(appClient, { role: "superadmin" }, async (client) => {
      expect(await countRows(client, "TenantSite")).toBe(2);
      const updated = await client.query(
        `UPDATE "TenantSite" SET "draftBasedOnVersion" = 1 WHERE "tenantId" = $1`,
        [seed.a.id],
      );
      expect(updated.rowCount).toBe(1);
      await expectSqlState(
        client.query(`DELETE FROM "TenantSite" WHERE "tenantId" = $1`, [seed.a.id]),
        "42501",
      );
    });
    await inContext(appClient, { role: "system" }, async (client) => {
      expect(await countRows(client, "TenantSite")).toBe(0);
    });
    // Un contexto plano con app.tenant_id mas role = superadmin tampoco hereda el aislamiento del tenant.
    await inContext(appClient, { role: "superadmin", tenantId: seed.a.id }, async (client) => {
      const { rows } = await client.query<{ tenantId: string }>(
        `SELECT "tenantId" FROM "TenantSite"`,
      );
      expect(rows).toHaveLength(2);
    });
  });

  it("un contexto de tenant no la escribe ni siquiera en su propio tenant: UPDATE no alcanza filas, INSERT 42501, DELETE 42501", async () => {
    await inContext(appClient, { tenantId: seed.a.id }, async (client) => {
      // El rol `app` tiene el privilegio (lo usa el superadmin); lo que lo frena para un tenant es la politica.
      const updated = await client.query(
        `UPDATE "TenantSite" SET "publishedVersion" = 9 WHERE "tenantId" = $1`,
        [seed.a.id],
      );
      expect(updated.rowCount).toBe(0);
    });
    await inContext(appClient, { tenantId: seed.a.id }, async (client) => {
      await expectSqlState(
        client.query(`DELETE FROM "TenantSite" WHERE "tenantId" = $1`, [seed.a.id]),
        "42501",
      );
    });
    await inContext(appClient, { tenantId: seed.a.id }, async (client) => {
      await expectSqlState(
        client.query(`INSERT INTO "TenantSite" ("tenantId") VALUES ($1)`, [seed.a.id]),
        "42501",
      );
    });
    expect(
      (
        await world.migrator.query(
          `SELECT "publishedVersion" FROM "TenantSite" WHERE "tenantId" = $1`,
          [seed.a.id],
        )
      ).rows[0],
    ).toEqual({ publishedVersion: 1 });
  });
});

describe("TenantSite · guard del ORM", () => {
  it("falla cerrado: sin tenantId en el where, o con el de otro tenant, lanza", async () => {
    await withTenantContext(world.sequelize, seed.a.id, async () => {
      await expect(TenantSiteModel.findAll({})).rejects.toBeInstanceOf(TenantGuardError);
      await expect(
        TenantSiteModel.findOne({ where: { tenantId: seed.b.id } }),
      ).rejects.toBeInstanceOf(TenantGuardError);
      const own = await TenantSiteModel.findOne({ where: { tenantId: seed.a.id } });
      expect(own?.publishedVersion).toBe(1);
    });
  });

  it("el superadmin sin tenant la lee por el modelo (D20) y la escribe SOLO nombrando el tenant objetivo", async () => {
    await withSuperadminContext(world.sequelize, async () => {
      const rows = await TenantSiteModel.findAll({ where: {} });
      expect(rows).toHaveLength(2);
      // Un UPDATE sin `tenantId` en el where (o con uno que no es un UUID) lo rechaza el guard.
      await expect(
        TenantSiteModel.update({ publishedVersion: 3 }, { where: {} }),
      ).rejects.toBeInstanceOf(TenantGuardError);
      await expect(
        TenantSiteModel.update({ publishedVersion: 3 }, { where: { publishedVersion: 1 } }),
      ).rejects.toBeInstanceOf(TenantGuardError);
      const [changed] = await TenantSiteModel.update(
        { draftBasedOnVersion: 1 },
        { where: { tenantId: seed.a.id } },
      );
      expect(changed).toBe(1);
      // Borrar no esta permitido para nadie.
      await expect(
        TenantSiteModel.destroy({ where: { tenantId: seed.a.id } }),
      ).rejects.toBeInstanceOf(TenantGuardError);
    });
  });
});
