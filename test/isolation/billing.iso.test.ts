import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

/**
 * Aislamiento de planes, suscripciones, features y pagos (M8-02; D20 y su ampliacion D24).
 *  - `Subscription`, `TenantFeature` y `Payment`: de tenant, RLS + FORCE, el superadmin las lee y no las escribe.
 *  - `system` lee `Subscription` SOLO por el id del proveedor (`app.provider_subscription_id`), una fila como maximo,
 *    sin escribir y sin tocar `Payment` ni `TenantFeature`.
 *  - `Plan`: catalogo global de solo lectura para `app`.
 */
describe("aislamiento · planes, suscripciones, features y pagos (M8-02, D24)", () => {
  let pg: TestPostgres;
  let app: Client;
  let migrator: Client;
  let seed: SeedResult;

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    seed = await seedTwoTenants(migrator);
  }, 240_000);

  afterAll(async () => {
    await app?.end();
    await migrator?.end();
    await pg?.stop();
  });

  const lookup = (providerSubscriptionId: string) => ({
    role: "system" as const,
    providerSubscriptionId,
  });
  const subscriptions = async (c: Client) =>
    (await c.query<{ id: string; tenantId: string }>(`SELECT "id", "tenantId" FROM "Subscription"`))
      .rows;

  describe("system: lectura puntual de Subscription por id del proveedor (D24)", () => {
    it("sin el id del proveedor, system no ve ninguna suscripcion (falla cerrado)", async () => {
      await inContext(app, { role: "system" }, async (c) => {
        expect(await subscriptions(c)).toEqual([]);
      });
    });

    it("con el id de la suscripcion de A ve SOLO esa fila; con el de B, solo la de B", async () => {
      await inContext(app, lookup(seed.a.providerSubscriptionId), async (c) => {
        expect(await subscriptions(c)).toEqual([
          { id: seed.a.subscriptionId, tenantId: seed.a.id },
        ]);
      });
      await inContext(app, lookup(seed.b.providerSubscriptionId), async (c) => {
        expect(await subscriptions(c)).toEqual([
          { id: seed.b.subscriptionId, tenantId: seed.b.id },
        ]);
      });
    });

    it("tambien ubica la suscripcion por su cambio de plan pendiente, y solo esa", async () => {
      await migrator.query(
        `UPDATE "Subscription" SET "pendingPlanId" = $2, "pendingProviderSubscriptionId" = 'mp-pendiente-a', "pendingPriceSnapshot" = 100
          WHERE "id" = $1`,
        [seed.a.subscriptionId, seed.plans.pro],
      );
      try {
        await inContext(app, lookup("mp-pendiente-a"), async (c) => {
          expect((await subscriptions(c)).map((row) => row.tenantId)).toEqual([seed.a.id]);
        });
      } finally {
        await migrator.query(
          `UPDATE "Subscription" SET "pendingPlanId" = NULL, "pendingProviderSubscriptionId" = NULL, "pendingPriceSnapshot" = NULL
            WHERE "id" = $1`,
          [seed.a.subscriptionId],
        );
      }
    });

    it("un id inexistente, vacio, un comodin o una inyeccion no devuelven nada ni mas de una fila", async () => {
      for (const probe of ["no-existe", "%", "mp-sub-%", "mp-sub-a-semilla' OR '1'='1", "_", "*"]) {
        await inContext(app, lookup(probe), async (c) => {
          expect(await subscriptions(c), probe).toEqual([]);
        });
      }
      await inContext(app, { role: "system", providerSubscriptionId: "" }, async (c) => {
        expect(await subscriptions(c)).toEqual([]);
      });
    });

    it("el id del proveedor sin el rol system no concede nada: tenant plano ve solo lo suyo; sin contexto, nada", async () => {
      await inContext(
        app,
        { tenantId: seed.a.id, providerSubscriptionId: seed.b.providerSubscriptionId },
        async (c) => {
          expect((await subscriptions(c)).map((row) => row.tenantId)).toEqual([seed.a.id]);
        },
      );
      await inContext(app, { providerSubscriptionId: seed.b.providerSubscriptionId }, async (c) => {
        expect(await subscriptions(c)).toEqual([]);
      });
    });

    it("system NO escribe Subscription (ni UPDATE ni INSERT ni DELETE) aun conociendo el id", async () => {
      await inContext(app, lookup(seed.a.providerSubscriptionId), async (c) => {
        const updated = await c.query(`UPDATE "Subscription" SET "status" = 'canceled'`);
        expect(updated.rowCount).toBe(0);
      });
      await inContext(app, lookup(seed.a.providerSubscriptionId), (c) =>
        expectSqlState(c.query(`DELETE FROM "Subscription"`), "42501"),
      );
      await inContext(app, lookup(seed.a.providerSubscriptionId), (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "Subscription" ("tenantId","planId","featuresSnapshot","priceSnapshot")
             VALUES ($1,$2,'{}'::jsonb,1)`,
            [seed.a.id, seed.plans.base],
          ),
          "42501",
        ),
      );
      expect(
        (
          await migrator.query(`SELECT "status" FROM "Subscription" WHERE "id" = $1`, [
            seed.a.subscriptionId,
          ])
        ).rows[0],
      ).toEqual({ status: "active" });
    });

    it("con el id del proveedor, system sigue sin ver Payment, TenantFeature ni nada mas de ningun tenant", async () => {
      await inContext(app, lookup(seed.a.providerSubscriptionId), async (c) => {
        for (const table of ["Payment", "TenantFeature", "Contact", "Lead", "User", "Listing"]) {
          expect(await countRows(c, table), table).toBe(0);
        }
        // Tenant lo lista (D20); el resto de D20 no cambia.
        expect(await countRows(c, "Tenant")).toBe(2);
      });
    });

    it("el superadmin no escribe Subscription ni Payment (solo lee, D20) y escribe TenantFeature solo desde el backoffice (M9-02, 045)", async () => {
      await inContext(app, { role: "superadmin" }, async (c) => {
        for (const table of ["Subscription", "Payment", "TenantFeature"]) {
          expect(await countRows(c, table), table).toBe(2);
        }
        const updated = await c.query(`UPDATE "Subscription" SET "status" = 'canceled'`);
        expect(updated.rowCount).toBe(0);
        const paymentUpdated = await c.query(`UPDATE "Payment" SET "status" = 'refunded'`);
        expect(paymentUpdated.rowCount).toBe(0);
      });
      // M9-02 (045): los add-ons y las features a medida los administra el superadmin (D1.1); antes solo se leian.
      await inContext(app, { role: "superadmin" }, async (c) => {
        const inserted = await c.query(
          `INSERT INTO "TenantFeature" ("tenantId","featureKey","source") VALUES ($1,'ai','custom')`,
          [seed.a.id],
        );
        expect(inserted.rowCount).toBe(1);
        expect(
          (await c.query(`UPDATE "TenantFeature" SET "enabled" = false`)).rowCount,
        ).toBeGreaterThan(0);
        expect(
          (await c.query(`DELETE FROM "TenantFeature" WHERE "featureKey" = 'ai'`)).rowCount,
        ).toBe(1);
      });
      // `system` sigue sin escribirla.
      await inContext(app, { role: "system" }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "TenantFeature" ("tenantId","featureKey","source") VALUES ($1,'ai','custom')`,
            [seed.a.id],
          ),
          "42501",
        ),
      );
    });
  });

  describe("tenant: sus filas y nada mas", () => {
    it("cada tenant ve solo su suscripcion, sus pagos y sus features", async () => {
      for (const [mine, other] of [
        [seed.a.id, seed.b.id],
        [seed.b.id, seed.a.id],
      ] as const) {
        await inContext(app, { tenantId: mine }, async (c) => {
          for (const table of ["Subscription", "Payment", "TenantFeature"]) {
            const { rows } = await c.query<{ tenantId: string }>(
              `SELECT "tenantId" FROM "${table}"`,
            );
            expect(rows.length, table).toBe(1);
            expect(
              rows.every((row) => row.tenantId === mine),
              `${table} mostro filas de ${other}`,
            ).toBe(true);
          }
        });
      }
    });

    it("un tenant no puede tocar la suscripcion, los pagos ni las features de otro (0 filas, 42501 o 23503)", async () => {
      await inContext(app, { tenantId: seed.a.id, paymentWriter: true }, async (c) => {
        const sub = await c.query(
          `UPDATE "Subscription" SET "status" = 'canceled' WHERE "id" = $1`,
          [seed.b.subscriptionId],
        );
        expect(sub.rowCount).toBe(0);
        const pay = await c.query(`UPDATE "Payment" SET "status" = 'refunded' WHERE "id" = $1`, [
          seed.b.paymentId,
        ]);
        expect(pay.rowCount).toBe(0);
      });
      // Un pago de A colgado de la suscripcion de B: lo frena RLS (WITH CHECK) o la FK compuesta.
      await inContext(app, { tenantId: seed.a.id, paymentWriter: true }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "Payment" ("tenantId","subscriptionId","providerPaymentId","status","amount","appliedKey")
             VALUES ($1,$2,'mp-pay-cruzado','approved',1,'k')`,
            [seed.a.id, seed.b.subscriptionId],
          ),
          "23503",
        ),
      );
      await inContext(app, { tenantId: seed.a.id, paymentWriter: true }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "Payment" ("tenantId","subscriptionId","providerPaymentId","status","amount","appliedKey")
             VALUES ($1,$2,'mp-pay-de-b','approved',1,'k')`,
            [seed.b.id, seed.b.subscriptionId],
          ),
          "42501",
        ),
      );
    });

    it("un tenant no se habilita features ni cambia el catalogo de planes (solo lectura)", async () => {
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "TenantFeature" ("tenantId","featureKey","source") VALUES ($1,'ai','addon')`,
            [seed.a.id],
          ),
          "42501",
        ),
      );
      // El rol `app` tiene el privilegio desde la 045 (lo usa el superadmin): lo frena la politica (solo SELECT para el tenant).
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        expect((await c.query(`UPDATE "TenantFeature" SET "enabled" = false`)).rowCount).toBe(0);
        expect((await c.query(`DELETE FROM "TenantFeature"`)).rowCount).toBe(0);
      });
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(`UPDATE "Plan" SET "priceAmount" = 1`), "42501"),
      );
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(`DELETE FROM "Plan"`), "42501"),
      );
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(`DELETE FROM "Payment"`), "42501"),
      );
    });

    it("el catalogo de planes es legible por todos (tenant, system, sin contexto) y no tiene datos de ningun tenant", async () => {
      for (const ctx of [{ tenantId: seed.a.id }, { role: "system" as const }, null]) {
        await inContext(app, ctx, async (c) => {
          const { rows } = await c.query<{ slug: string }>(
            `SELECT "slug" FROM "Plan" ORDER BY "slug"`,
          );
          expect(rows.map((row) => row.slug)).toEqual(["base", "full", "premium", "pro"]);
        });
      }
    });

    it("el id de pago del proveedor es unico: repetirlo (aun de otro tenant) lo frena la base", async () => {
      await inContext(app, { tenantId: seed.a.id, paymentWriter: true }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "Payment" ("tenantId","subscriptionId","providerPaymentId","status","amount","appliedKey")
             VALUES ($1,$2,$3,'approved',1,'k')`,
            [seed.a.id, seed.a.subscriptionId, seed.b.providerPaymentId],
          ),
          "23505",
        ),
      );
    });

    it("la suscripcion es una por tenant", async () => {
      await migrator.query(
        `DELETE FROM "Subscription" WHERE "id" = '00000000-0000-0000-0000-000000000000'`,
      );
      await expect(
        migrator.query(
          `INSERT INTO "Subscription" ("tenantId","planId","featuresSnapshot","priceSnapshot")
           VALUES ($1,$2,'{}'::jsonb,1)`,
          [seed.a.id, seed.plans.base],
        ),
      ).rejects.toMatchObject({ code: "23505" });
    });
  });

  it("no se creo ninguna funcion SECURITY DEFINER nueva (siguen siendo las cinco de D20 ampliada)", async () => {
    const { rows } = await migrator.query<{ name: string }>(
      `SELECT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE p.prosecdef AND n.nspname = 'public' ORDER BY 1`,
    );
    expect(rows.map((row) => row.name)).toEqual([
      "auth_lookup_invitation",
      "auth_lookup_password_reset",
      "auth_lookup_refresh_token",
      "auth_lookup_user_by_email",
      "site_lookup_key",
    ]);
  });
});
