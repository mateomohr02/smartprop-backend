import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSubscriptionLookupRepository } from "../../src/db/repositories/subscription-lookup.repository.js";
import { createTenantStatusRepository } from "../../src/db/repositories/tenant-status.repository.js";
import {
  openContext,
  TenancyError,
  withProviderLookupContext,
  withTenantContext,
} from "../../src/shared/tenancy/index.js";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";

/**
 * Lecturas y escrituras del rol `system` para el cobro (D20 y D24): ubicar al tenant de un webhook por el id del proveedor
 * y cambiar `Tenant.status` por un pago confirmado. Postgres real, rol `app` (RLS activo), dos tenants.
 */
describe("repositorios del rol system para el cobro (M8-03, D24)", () => {
  let h: AuthHarness;

  beforeAll(async () => {
    h = await startAuthHarness();
  }, 240_000);
  afterAll(async () => {
    await h?.close();
  });
  beforeEach(async () => {
    await h.reset();
  });

  const lookup = () => createSubscriptionLookupRepository(h.sequelize);
  const statuses = () => createTenantStatusRepository(h.sequelize);

  describe("ubicar la suscripcion por el id del proveedor", () => {
    it("devuelve la suscripcion y el tenant de ESE id, y null si no existe", async () => {
      expect(await lookup().findByProviderSubscriptionId(h.seed.a.providerSubscriptionId)).toEqual({
        subscriptionId: h.seed.a.subscriptionId,
        tenantId: h.seed.a.id,
      });
      expect(await lookup().findByProviderSubscriptionId(h.seed.b.providerSubscriptionId)).toEqual({
        subscriptionId: h.seed.b.subscriptionId,
        tenantId: h.seed.b.id,
      });
      expect(await lookup().findByProviderSubscriptionId("mp-sub-no-existe")).toBeNull();
    });

    it("tambien ubica el cambio de plan pendiente (el mismo tipo de id)", async () => {
      await h.migrator.query(
        `UPDATE "Subscription" SET "pendingPlanId" = $2, "pendingProviderSubscriptionId" = 'mp-pend-b', "pendingPriceSnapshot" = 100 WHERE "id" = $1`,
        [h.seed.b.subscriptionId, h.seed.plans.premium],
      );
      expect(await lookup().findByProviderSubscriptionId("mp-pend-b")).toEqual({
        subscriptionId: h.seed.b.subscriptionId,
        tenantId: h.seed.b.id,
      });
    });

    it("si un id identifica a mas de una suscripcion lo informa como ambiguo (no elige una)", async () => {
      await h.migrator.query(
        `UPDATE "Subscription" SET "pendingPlanId" = $2, "pendingProviderSubscriptionId" = $3, "pendingPriceSnapshot" = 100 WHERE "id" = $1`,
        [h.seed.b.subscriptionId, h.seed.plans.premium, h.seed.a.providerSubscriptionId],
      );
      expect(await lookup().findByProviderSubscriptionId(h.seed.a.providerSubscriptionId)).toBe(
        "ambiguous",
      );
    });

    it("selecciona SOLO id y tenantId (RLS no recorta columnas): nunca el snapshot, el precio ni los ids del proveedor", async () => {
      const queries: string[] = [];
      const options = (h.sequelize as unknown as { options: { logging: unknown } }).options;
      options.logging = (sql: string) => queries.push(sql);
      try {
        await lookup().findByProviderSubscriptionId(h.seed.a.providerSubscriptionId);
      } finally {
        options.logging = false;
      }
      const select = queries.find((sql) => sql.includes('FROM "Subscription"'));
      expect(select).toBeDefined();
      expect(select).toMatch(/SELECT "id", "tenantId" FROM "Subscription"/);
      expect(select).not.toMatch(/featuresSnapshot|priceSnapshot|currentPeriodEnd|\*/);
    });

    it("el contexto del lookup no filtra: la transaccion siguiente no ve suscripciones", async () => {
      await lookup().findByProviderSubscriptionId(h.seed.a.providerSubscriptionId);
      const [rows] = (await h.sequelize.query(`SELECT count(*)::int AS n FROM "Subscription"`)) as [
        Array<{ n: number }>,
        unknown,
      ];
      // Sin contexto (otra conexion del pool, sin `app.tenant_id`), RLS no deja ver nada.
      expect(rows[0]!.n).toBe(0);
    });
  });

  describe("withProviderLookupContext", () => {
    it("rechaza un id con forma rara sin abrir transaccion", async () => {
      for (const bad of ["", "a b", "x;y", "a".repeat(65), "../x", "mp:sub", "con\nsalto"]) {
        await expect(
          withProviderLookupContext(h.sequelize, bad, () => Promise.resolve(1)),
          JSON.stringify(bad),
        ).rejects.toBeInstanceOf(TenancyError);
      }
    });

    it("el id del proveedor es solo del contexto system: un contexto de tenant lo rechaza", async () => {
      await expect(
        openContext(h.sequelize, {
          kind: "tenant",
          tenantId: h.seed.a.id,
          providerSubscriptionId: "mp-sub-a-semilla",
        }),
      ).rejects.toBeInstanceOf(TenancyError);
      await expect(
        openContext(h.sequelize, {
          kind: "superadmin",
          providerSubscriptionId: "mp-sub-a-semilla",
        }),
      ).rejects.toBeInstanceOf(TenancyError);
    });

    it("no se anida dentro de otro contexto (un tenant por transaccion)", async () => {
      await expect(
        withTenantContext(h.sequelize, h.seed.a.id, () =>
          withProviderLookupContext(h.sequelize, "mp-sub-a-semilla", () => Promise.resolve(1)),
        ),
      ).rejects.toBeInstanceOf(TenancyError);
    });
  });

  describe("Tenant.status por un pago confirmado (system, solo status)", () => {
    const status = async (tenant: "a" | "b"): Promise<string> =>
      (
        await h.migrator.query<{ status: string }>(
          `SELECT "status" FROM "Tenant" WHERE "id" = $1`,
          [h.seed[tenant].id],
        )
      ).rows[0]!.status;

    it("cambia el estado del tenant pedido segun la decision y solo el de ese tenant", async () => {
      // Solo el superadmin cambia el estado a mano (trigger de columnas de Tenant): se siembra con ese rol.
      await h.migrator.query("BEGIN");
      await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await h.migrator.query(`UPDATE "Tenant" SET "status" = 'blocked'`);
      await h.migrator.query("COMMIT");
      const seen: Array<{ status: string; timezone: string }> = [];
      const next = await statuses().transition(h.seed.a.id, (tenant) => {
        seen.push(tenant);
        return "active";
      });
      expect(next).toBe("active");
      expect(seen).toEqual([{ status: "blocked", timezone: "America/Argentina/Cordoba" }]);
      expect(await status("a")).toBe("active");
      expect(await status("b")).toBe("blocked");
    });

    it("sin decision (null), con el mismo estado o con un tenant inexistente no cambia nada", async () => {
      expect(await statuses().transition(h.seed.a.id, () => null)).toBeNull();
      expect(await statuses().transition(h.seed.a.id, () => "active")).toBeNull();
      expect(
        await statuses().transition("00000000-0000-4000-8000-000000000000", () => "active"),
      ).toBeNull();
      expect(await status("a")).toBe("active");
    });

    it("la base impide que `system` cambie otra cosa que el estado (trigger de columnas de Tenant)", async () => {
      // El repositorio solo escribe `status` y `updatedAt`; un intento directo de tocar otra columna falla.
      await expect(
        h.sequelize.transaction(async (transaction) => {
          await h.sequelize.query(`SELECT set_config('app.role', 'system', true)`, { transaction });
          await h.sequelize.query(`UPDATE "Tenant" SET "domain" = 'robado.example.com'`, {
            transaction,
          });
        }),
      ).rejects.toThrow();
      const { rows } = await h.migrator.query<{ domain: string }>(
        `SELECT "domain" FROM "Tenant" WHERE "id" = $1`,
        [h.seed.a.id],
      );
      expect(rows[0]!.domain).toBe(h.seed.a.domain);
    });
  });
});
