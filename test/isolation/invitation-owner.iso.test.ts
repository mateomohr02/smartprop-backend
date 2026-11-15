import { afterAll, describe, expect, it } from "vitest";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import { startIsolationWorld } from "../../test-utils/isolation-world.js";

/**
 * M9-02/M9-03 · Invitacion del titular. La migracion 035 admite `owner` en `Invitation.role` (lo invita el script `onboard`)
 * y agrega una politica RESTRICTIVA de INSERT (`role <> 'owner'`) que vale para el rol `app` en TODOS los contextos: la API
 * (usuario del panel, superadmin, system) no puede crear una invitacion de titular ni por un bug. El script usa `migrator`
 * (no pasa por RLS) y sigue pudiendo (lo prueba `scripts/onboard` contra estas mismas migraciones).
 */
const world = await startIsolationWorld();
const { seed, appClient, migrator } = world;

afterAll(async () => {
  await world.stop();
});

const insert = (role: string, email: string) => ({
  text: `INSERT INTO "Invitation" ("tenantId","emailNorm","role","tokenHash","expiresAt","name")
         VALUES ($1,$2,$3,$4, now() + interval '7 days', 'Invitado')`,
  values: [seed.a.id, email, role, `tok-${email}`],
});

describe("Invitation · el rol owner solo lo invita el script", () => {
  it("el contexto de tenant invita admin y agent pero no owner (42501)", async () => {
    for (const role of ["admin", "agent"]) {
      await inContext(appClient, { tenantId: seed.a.id }, async (c) => {
        const q = insert(role, `${role}-iso@example.com`);
        expect((await c.query(q.text, q.values)).rowCount).toBe(1);
      });
    }
    await inContext(appClient, { tenantId: seed.a.id }, async (c) => {
      const q = insert("owner", "owner-iso@example.com");
      await expectSqlState(c.query(q.text, q.values), "42501");
    });
  });

  it("ni el superadmin ni system (ni un contexto sin tenant) crean una invitacion de owner", async () => {
    for (const ctx of [{ role: "superadmin" as const }, { role: "system" as const }, null]) {
      await inContext(appClient, ctx, async (c) => {
        const q = insert("owner", "owner-otro@example.com");
        await expectSqlState(c.query(q.text, q.values), "42501");
      });
    }
  });

  it("el rol migrator (script onboard) si puede, y el owner invitado queda guardado", async () => {
    const q = insert("owner", "titular-script@example.com");
    await migrator.query(q.text, q.values);
    const found = await migrator.query(
      `SELECT "role" FROM "Invitation" WHERE "emailNorm" = 'titular-script@example.com'`,
    );
    expect(found.rows).toEqual([{ role: "owner" }]);
    // El tenant la ve (es suya) pero no puede crear otra: la politica solo mira el INSERT.
    await inContext(appClient, { tenantId: seed.a.id }, async (c) => {
      expect(await countRows(c, "Invitation", `"role" = 'owner'`)).toBe(1);
    });
  });
});
