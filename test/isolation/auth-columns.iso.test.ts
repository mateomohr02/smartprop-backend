import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

/**
 * Aislamiento de las columnas de la migracion 011 (`User.totpLastStep`, `RefreshToken.mfaVerifiedAt`) y
 * del titular unico: agregar columnas no abre ninguna via nueva (SEC-10, SEC-11, SEC-15).
 */
describe("aislamiento · columnas de la migracion 011 (paso TOTP, marca de 2FA, titular unico)", () => {
  let pg: TestPostgres;
  let app: Client;
  let migrator: Client;
  let seed: SeedResult;
  let rootTokenId: string;

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    seed = await seedTwoTenants(migrator);
    rootTokenId = (
      await migrator.query<{ id: string }>(
        `SELECT "id" FROM "RefreshToken" WHERE "tenantId" IS NULL`,
      )
    ).rows[0]!.id;
  });

  afterAll(async () => {
    await app?.end();
    await migrator?.end();
    await pg?.stop();
  });

  const setStep = (client: Client, userId: string) =>
    client.query(`UPDATE "User" SET "totpLastStep" = 7 WHERE "id" = $1`, [userId]);
  const setMfa = (client: Client, tokenId: string) =>
    client.query(`UPDATE "RefreshToken" SET "mfaVerifiedAt" = now() WHERE "id" = $1`, [tokenId]);

  it("el superadmin autenticado avanza SOLO su propio paso TOTP y su propia marca de sesion", async () => {
    await inContext(app, { role: "superadmin", userId: seed.superadminId }, async (c) => {
      expect((await setStep(c, seed.superadminId)).rowCount).toBe(1);
      expect((await setMfa(c, rootTokenId)).rowCount).toBe(1);
    });
  });

  it("el superadmin no toca el paso TOTP ni la marca de las sesiones de ningun tenant (SEC-15)", async () => {
    await inContext(app, { role: "superadmin", userId: seed.superadminId }, async (c) => {
      for (const userId of [seed.a.ownerId, seed.b.ownerId, seed.a.agentId]) {
        expect((await setStep(c, userId)).rowCount, userId).toBe(0);
      }
      for (const tokenId of [seed.a.refreshTokenId, seed.b.refreshTokenId]) {
        expect((await setMfa(c, tokenId)).rowCount, tokenId).toBe(0);
      }
    });
  });

  it("un superadmin sin `app.user_id` (antes del 2FA) no escribe nada, ni siquiera lo propio", async () => {
    await inContext(app, { role: "superadmin" }, async (c) => {
      expect((await setStep(c, seed.superadminId)).rowCount).toBe(0);
      expect((await setMfa(c, rootTokenId)).rowCount).toBe(0);
    });
  });

  it("el contexto `system` (auditoria previa al 2FA) no lee ni escribe User ni RefreshToken", async () => {
    await inContext(app, { role: "system" }, async (c) => {
      expect((await c.query(`SELECT "totpLastStep" FROM "User"`)).rowCount).toBe(0);
      expect((await c.query(`SELECT "mfaVerifiedAt" FROM "RefreshToken"`)).rowCount).toBe(0);
      expect((await setStep(c, seed.superadminId)).rowCount).toBe(0);
      expect((await setMfa(c, rootTokenId)).rowCount).toBe(0);
    });
  });

  it("un tenant no ve ni modifica el paso TOTP / la marca del superadmin ni los del otro tenant", async () => {
    await inContext(app, { tenantId: seed.a.id }, async (c) => {
      expect(
        (await c.query(`SELECT 1 FROM "User" WHERE "id" = $1`, [seed.superadminId])).rowCount,
      ).toBe(0);
      expect((await setStep(c, seed.superadminId)).rowCount).toBe(0);
      expect((await setStep(c, seed.b.ownerId)).rowCount).toBe(0);
      expect((await setMfa(c, rootTokenId)).rowCount).toBe(0);
      expect((await setMfa(c, seed.b.refreshTokenId)).rowCount).toBe(0);
    });
  });

  it("sin contexto (`app.tenant_id` vacio) las columnas nuevas tampoco devuelven filas (SEC-10)", async () => {
    await inContext(app, null, async (c) => {
      expect((await c.query(`SELECT "totpLastStep" FROM "User"`)).rowCount).toBe(0);
      expect((await c.query(`SELECT "mfaVerifiedAt" FROM "RefreshToken"`)).rowCount).toBe(0);
    });
  });

  it("titular unico: RLS no oculta el indice; un tenant no puede promover a un segundo titular", async () => {
    await inContext(app, { tenantId: seed.a.id }, async (c) => {
      await expectSqlState(
        c.query(`UPDATE "User" SET "role" = 'owner' WHERE "id" = $1`, [seed.a.agentId]),
        "23505",
      );
    });
    // Y el titular de B es otro: el indice es por tenant.
    const { rows } = await migrator.query(
      `SELECT "tenantId" FROM "User" WHERE "role" = 'owner' ORDER BY 1`,
    );
    expect(rows).toHaveLength(2);
  });
});
