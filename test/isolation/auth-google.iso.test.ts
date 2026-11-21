import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import {
  FAILURE_URL,
  SUCCESS_PREFIX,
  startGoogleWorld,
  type GoogleWorld,
} from "../../test-utils/google-world.js";
import {
  linkGoogleSub,
  readGoogleSub,
  withSuperadminContext,
  withSystemContext,
  withTenantContext,
} from "../../src/shared/tenancy/index.js";

/**
 * Aislamiento del inicio de sesion con Google (D28): `User.googleSub` (migracion 052) no abre ninguna via entre
 * tenants (SEC-01, SEC-10, SEC-11, SEC-15) y el rechazo es indistinguible (SEC-14). Bloqueante.
 */
describe("aislamiento · inicio de sesion con Google (D28)", () => {
  let w: GoogleWorld;
  let app: Client;

  beforeAll(async () => {
    w = await startGoogleWorld();
    app = await w.h.pg.connect("app");
  });
  afterAll(async () => {
    await app?.end();
    await w?.h.close();
  });

  const subOf = async (userId: string) =>
    (await w.h.migrator.query(`SELECT "googleSub" FROM "User" WHERE "id" = $1`, [userId])).rows[0]
      .googleSub as string | null;

  it("el catalogo sigue con RLS forzado en User y la columna nueva no crea politicas ni funciones", async () => {
    const rls = await w.h.migrator.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'User'`,
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    // Ninguna funcion SECURITY DEFINER nueva (SEC-13): siguen exactamente las cinco de D20 ampliada.
    const definers = await w.h.migrator.query(
      `SELECT proname FROM pg_proc WHERE prosecdef = true AND pronamespace = 'public'::regnamespace ORDER BY 1`,
    );
    expect(definers.rows.map((r) => r.proname)).toEqual([
      "auth_lookup_invitation",
      "auth_lookup_password_reset",
      "auth_lookup_refresh_token",
      "auth_lookup_user_by_email",
      "site_lookup_key",
    ]);
  });

  it("el vinculo de un tenant no toca ni lee usuarios del otro (SEC-01): 0 filas, B intacto", async () => {
    await w.h.reset();
    w.rebuild();
    const { sequelize } = w.h;
    const outcome = await withTenantContext(sequelize, w.h.seed.a.id, async () => ({
      // A intenta vincular y leer un usuario de B, aun conociendo su id y su tenantId.
      linkedB: await linkGoogleSub(sequelize, w.h.seed.b.ownerId, w.h.seed.b.id, "intruso"),
      readB: await readGoogleSub(sequelize, w.h.seed.b.ownerId, w.h.seed.b.id),
      // Y con el tenantId de A pero el usuario de B.
      linkedMixed: await linkGoogleSub(sequelize, w.h.seed.b.ownerId, w.h.seed.a.id, "intruso"),
      linkedOwn: await linkGoogleSub(sequelize, w.h.seed.a.ownerId, w.h.seed.a.id, "propio"),
    }));
    expect(outcome).toEqual({ linkedB: false, readB: null, linkedMixed: false, linkedOwn: true });
    expect(await subOf(w.h.seed.b.ownerId)).toBeNull();
    expect(await subOf(w.h.seed.a.ownerId)).toBe("propio");
  });

  it("sin app.tenant_id (SEC-10) y con roles system o superadmin (SEC-11, SEC-15) no hay filas ni escritura de googleSub", async () => {
    await w.h.reset();
    w.rebuild();
    await w.h.migrator.query(`UPDATE "User" SET "googleSub" = 'ya-vinculado' WHERE "id" = $1`, [
      w.h.seed.a.ownerId,
    ]);
    await inContext(app, null, async (c) => {
      expect((await c.query(`SELECT "googleSub" FROM "User"`)).rowCount).toBe(0);
      expect(
        (await c.query(`UPDATE "User" SET "googleSub" = 'x' WHERE "id" = $1`, [w.h.seed.a.ownerId]))
          .rowCount,
      ).toBe(0);
    });
    await inContext(app, { role: "system" }, async (c) => {
      expect((await c.query(`SELECT "googleSub" FROM "User"`)).rowCount).toBe(0);
    });
    await inContext(app, { role: "superadmin", userId: w.h.seed.superadminId }, async (c) => {
      // Solo ve su propia fila (sin sub); nunca las de los tenants.
      const rows = (await c.query(`SELECT "id", "googleSub" FROM "User"`)).rows;
      expect(rows.map((r) => r.id)).toEqual([w.h.seed.superadminId]);
      expect(
        (await c.query(`UPDATE "User" SET "googleSub" = 'x' WHERE "id" = $1`, [w.h.seed.a.ownerId]))
          .rowCount,
      ).toBe(0);
    });
    // Los contextos privilegiados tampoco pasan por el helper de la API.
    const { sequelize } = w.h;
    expect(
      await withSystemContext(sequelize, () =>
        linkGoogleSub(sequelize, w.h.seed.b.ownerId, w.h.seed.b.id, "x"),
      ),
    ).toBe(false);
    expect(
      await withSuperadminContext(
        sequelize,
        () => linkGoogleSub(sequelize, w.h.seed.b.ownerId, w.h.seed.b.id, "x"),
        { userId: w.h.seed.superadminId },
      ),
    ).toBe(false);
    expect(await subOf(w.h.seed.b.ownerId)).toBeNull();
    expect(await subOf(w.h.seed.a.ownerId)).toBe("ya-vinculado");
  });

  it("el sub es unico entre tenants aunque RLS oculte las filas ajenas (el indice no se filtra por tenant)", async () => {
    await w.h.reset();
    w.rebuild();
    await w.h.migrator.query(`UPDATE "User" SET "googleSub" = 'compartido' WHERE "id" = $1`, [
      w.h.seed.a.ownerId,
    ]);
    await inContext(app, { tenantId: w.h.seed.b.id }, async (c) => {
      await expectSqlState(
        c.query(`UPDATE "User" SET "googleSub" = 'compartido' WHERE "id" = $1`, [
          w.h.seed.b.ownerId,
        ]),
        "23505",
      );
    });
  });

  it("un tenant no ve el googleSub de otro ni el del superadmin", async () => {
    await w.h.reset();
    w.rebuild();
    await w.h.migrator.query(`UPDATE "User" SET "googleSub" = 'solo-de-b' WHERE "id" = $1`, [
      w.h.seed.b.ownerId,
    ]);
    await inContext(app, { tenantId: w.h.seed.a.id }, async (c) => {
      const subs = (await c.query(`SELECT "googleSub" FROM "User"`)).rows.map((r) => r.googleSub);
      expect(subs).not.toContain("solo-de-b");
    });
  });

  it("SEC-14 · cuenta de otro tenant, inexistente, superadmin y sub ajeno: la misma respuesta, y nadie cambia", async () => {
    await w.h.reset();
    w.rebuild();
    await w.signInWithGoogle({ email: w.h.seed.a.ownerEmail, sub: "sub-de-a" });
    const before = (await w.h.migrator.query(`SELECT "id", "googleSub" FROM "User" ORDER BY "id"`))
      .rows;

    // Alguien con el sub de A intenta entrar a la cuenta de B (cuenta existente de otro tenant).
    const results = [
      await w.signInWithGoogle({ email: w.h.seed.b.ownerEmail, sub: "sub-de-a" }),
      await w.signInWithGoogle({ email: "no-existe@example.com", sub: "sub-de-a" }),
      await w.signInWithGoogle({ email: w.h.seed.superadminEmail, sub: "sub-de-a" }),
      await w.signInWithGoogle({ email: w.h.seed.a.ownerEmail, sub: "sub-de-b" }),
    ];
    for (const res of results) {
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(FAILURE_URL);
    }
    const shapes = results.map((r) =>
      JSON.stringify([r.status, r.headers.location, r.headers["set-cookie"]]),
    );
    for (const shape of shapes) expect(shape).toBe(shapes[0]);
    expect(
      (await w.h.migrator.query(`SELECT "id", "googleSub" FROM "User" ORDER BY "id"`)).rows,
    ).toEqual(before);
  });

  it("un ticket de A solo abre la sesion de A; el refresh token nace en A y B no cambia", async () => {
    await w.h.reset();
    w.rebuild();
    const ticket = w.ticketOf(
      await w.signInWithGoogle({ email: w.h.seed.a.ownerEmail, sub: "sub-a" }),
    );
    expect(SUCCESS_PREFIX).toBeTruthy();
    expect((await w.exchange(ticket)).status).toBe(200);
    const rows = (
      await w.h.migrator.query(
        `SELECT "tenantId", "userId" FROM "RefreshToken" WHERE "userId" = $1`,
        [w.h.seed.a.ownerId],
      )
    ).rows;
    expect(rows).toEqual([{ tenantId: w.h.seed.a.id, userId: w.h.seed.a.ownerId }]);
    expect(
      (
        await w.h.migrator.query(
          `SELECT 1 FROM "RefreshToken" WHERE "tenantId" = $1 AND "userId" = $2`,
          [w.h.seed.b.id, w.h.seed.a.ownerId],
        )
      ).rowCount,
    ).toBe(0);
  });

  it("login CSRF: el ticket de A canjeado con el binding de otro navegador da 401, no abre sesion y no se quema", async () => {
    await w.h.reset();
    w.rebuild();
    const ticket = w.ticketOf(
      await w.signInWithGoogle({ email: w.h.seed.a.ownerEmail, sub: "sub-a" }),
    );
    const victimBinding = w.lastBinding;
    await w.start(); // el atacante inicia su propio flujo: otro binding
    const before = (await w.h.migrator.query(`SELECT count(*)::int AS n FROM "RefreshToken"`))
      .rows[0].n;
    const stolen = await w.exchange(ticket, undefined, w.lastBinding);
    expect(stolen.status).toBe(401);
    expect(stolen.headers["set-cookie"]).toBeUndefined();
    expect(
      (await w.h.migrator.query(`SELECT count(*)::int AS n FROM "RefreshToken"`)).rows[0].n,
    ).toBe(before);
    expect((await w.exchange(ticket, undefined, victimBinding)).status).toBe(200);
  });
});
