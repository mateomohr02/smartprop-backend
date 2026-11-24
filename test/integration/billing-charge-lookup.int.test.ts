import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createChargeLookupRepository } from "../../src/db/repositories/charge-lookup.repository.js";
import {
  openContext,
  TenancyError,
  withChargeLookupContext,
} from "../../src/shared/tenancy/index.js";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";

/**
 * Lectura puntual de `Charge` por id para el rol `system` (D20 ampliada, D43, migracion 055): ubica al tenant de un pago `chg:`.
 * Postgres real, rol `app` (RLS activo), dos tenants.
 */
describe("repositorio system de Charge por id (D43)", () => {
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
  const lookup = () => createChargeLookupRepository(h.sequelize);

  it("devuelve el cobro y el tenant de ESE id, y null si no existe; solo esos dos campos", async () => {
    expect(await lookup().findById(h.seed.a.chargeId)).toEqual({
      chargeId: h.seed.a.chargeId,
      tenantId: h.seed.a.id,
    });
    expect(await lookup().findById(h.seed.b.chargeId)).toEqual({
      chargeId: h.seed.b.chargeId,
      tenantId: h.seed.b.id,
    });
    expect(await lookup().findById("11111111-1111-4111-8111-111111111111")).toBeNull();
    expect(Object.keys((await lookup().findById(h.seed.a.chargeId))!).sort()).toEqual([
      "chargeId",
      "tenantId",
    ]);
  });

  it("dentro del contexto de busqueda solo se ve la fila pedida: el resto de Charge y las demas tablas, no", async () => {
    await withChargeLookupContext(h.sequelize, h.seed.a.chargeId, async ({ transaction }) => {
      const [charges] = await h.sequelize.query(`SELECT "id" FROM "Charge"`, { transaction });
      expect(charges).toEqual([{ id: h.seed.a.chargeId }]);
      for (const table of ["Payment", "Subscription", "User", "Lead"]) {
        const [rows] = await h.sequelize.query(`SELECT 1 FROM "${table}"`, { transaction });
        expect(rows, table).toEqual([]);
      }
    });
  });

  it("el id del cobro es solo del contexto system y debe ser un UUID (nunca un dato crudo del request)", async () => {
    await expect(
      openContext(h.sequelize, {
        kind: "tenant",
        tenantId: h.seed.a.id,
        chargeId: h.seed.b.chargeId,
      }),
    ).rejects.toBeInstanceOf(TenancyError);
    await expect(
      openContext(h.sequelize, { kind: "superadmin", chargeId: h.seed.b.chargeId }),
    ).rejects.toBeInstanceOf(TenancyError);
    for (const bad of ["x", "' OR 1=1 --", "", "11111111-1111-4111-8111-11111111111"]) {
      await expect(
        openContext(h.sequelize, { kind: "system", chargeId: bad }),
        bad,
      ).rejects.toBeInstanceOf(TenancyError);
    }
  });
});
