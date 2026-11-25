import {
  ADMIN_AUDIT_ACTIONS,
  AdminTenantDetailResponseSchema,
  type AdminTenantDetailDto,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import { diffSnapshots, snapshotTenant } from "../../test-utils/isolation-world.js";

/**
 * D45.1: la marca de bonificada la pone y la quita SOLO el superadmin (`PUT`/`DELETE /admin/tenants/:id/complimentary`), con
 * motivo obligatorio y `AuditLog` sin el texto del motivo. Postgres real con RLS: el trigger `tenant_protect_columns` y el CHECK
 * de la migracion 062 hacen cumplir lo que dice la API.
 */
describe("marca de bonificada en el backoffice (D45.1)", () => {
  let w: BillingWorld;
  const UNKNOWN = "00000000-0000-4000-8000-00000000dead";
  const REASON = "Demo de SmartBusiness";

  beforeAll(async () => {
    w = await startBillingWorld();
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.reset();
    await w.signInRoot();
    // Los tenants sembrados ya pagan (id del proveedor): para poder marcarlos se les saca, salvo en las pruebas de la regla.
    await w.q(`UPDATE "Subscription" SET "providerSubscriptionId" = NULL`);
  });

  const url = (id: string) => `/api/v1/admin/tenants/${id}/complimentary`;
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const put = (id: string, body: object) =>
    request(w.app).put(url(id)).set(bearer(w.root)).send(body);
  const del = (id: string) => request(w.app).delete(url(id)).set(bearer(w.root));
  const detail = async (id: string): Promise<AdminTenantDetailDto> =>
    AdminTenantDetailResponseSchema.parse(
      (await request(w.app).get(`/api/v1/admin/tenants/${id}`).set(bearer(w.root)).expect(200))
        .body,
    ).data!;
  const audits = () =>
    w.q<{ action: string; entity: string; entityId: string; before: unknown; after: unknown }>(
      `SELECT "action","entity","entityId","before","after" FROM "AuditLog"
        WHERE "action" IN ($1,$2) ORDER BY "createdAt","id"`,
      [ADMIN_AUDIT_ACTIONS.tenantComplimentarySet, ADMIN_AUDIT_ACTIONS.tenantComplimentaryCleared],
    );
  const columns = (id: string) =>
    w.q<{ reason: string | null; since: Date | null }>(
      `SELECT "complimentaryReason" AS reason, "complimentarySince" AS since FROM "Tenant" WHERE "id" = $1`,
      [id],
    );

  it("el detalle del backoffice expone la marca: sin ella `complimentary` es null", async () => {
    expect((await detail(w.tenantId.a)).complimentary).toBeNull();
  });

  it("PUT pone la marca con motivo, devuelve el detalle (contrato de shared) y audita SIN el texto del motivo", async () => {
    const before = w.h.clock.now();
    const res = await put(w.tenantId.a, { reason: `  ${REASON}  ` }).expect(200);
    const dto = AdminTenantDetailResponseSchema.parse(res.body).data!;
    expect(dto.id).toBe(w.tenantId.a);
    expect(dto.complimentary).toEqual({ reason: REASON, since: before.toISOString() });
    expect((await detail(w.tenantId.a)).complimentary).toEqual(dto.complimentary);

    const log = await audits();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      action: "admin.tenant.complimentary_set",
      entity: "Tenant",
      entityId: w.tenantId.a,
      before: { complimentary: false },
      after: { complimentary: true },
    });
    expect(JSON.stringify(log)).not.toContain(REASON);
  });

  it("una inmobiliaria que ya paga (suscripcion con providerSubscriptionId) no se bonifica: 409 SUBSCRIPTION_ACTIVE; el DELETE sigue permitido", async () => {
    await put(w.tenantId.a, { reason: REASON }).expect(200);
    // Ahora confirma una suscripcion de pago: el PUT se rechaza y nada cambia.
    await w.q(
      `UPDATE "Subscription" SET "providerSubscriptionId" = 'mp-sub-activa-1' WHERE "tenantId" = $1`,
      [w.tenantId.a],
    );
    const before = await columns(w.tenantId.a);
    const auditsBefore = (await audits()).length;
    const res = await put(w.tenantId.a, { reason: "Otro motivo" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("SUBSCRIPTION_ACTIVE");
    expect(res.body.message).toBe("La inmobiliaria ya paga una suscripción: no se puede bonificar");
    expect(await columns(w.tenantId.a)).toEqual(before);
    expect(await audits()).toHaveLength(auditsBefore);

    // Un tenant sin marca que ya paga tampoco se marca.
    await w.q(
      `UPDATE "Subscription" SET "providerSubscriptionId" = 'mp-sub-activa-2' WHERE "tenantId" = $1`,
      [w.tenantId.b],
    );
    const other = await put(w.tenantId.b, { reason: REASON });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe("SUBSCRIPTION_ACTIVE");
    expect(await columns(w.tenantId.b)).toEqual([{ reason: null, since: null }]);

    // Quitar la marca siempre se puede.
    await del(w.tenantId.a).expect(200);
    expect(await columns(w.tenantId.a)).toEqual([{ reason: null, since: null }]);
  });

  it("sin fila Subscription o con una sin id del proveedor, si se puede marcar", async () => {
    await w.q(`DELETE FROM "Payment" WHERE "tenantId" = $1`, [w.tenantId.b]);
    await w.q(`DELETE FROM "Subscription" WHERE "tenantId" = $1`, [w.tenantId.b]);
    await put(w.tenantId.b, { reason: REASON }).expect(200);
    await put(w.tenantId.a, { reason: REASON }).expect(200);
  });

  it("repetir el mismo pedido no cambia nada ni audita; otro motivo lo actualiza y conserva la fecha de alta", async () => {
    await put(w.tenantId.a, { reason: REASON }).expect(200);
    const [first] = await columns(w.tenantId.a);
    w.h.clock.advance(3_600_000);
    await w.signInRoot();
    await put(w.tenantId.a, { reason: REASON }).expect(200);
    expect(await audits()).toHaveLength(1);

    await put(w.tenantId.a, { reason: "Piloto acordado" }).expect(200);
    const [second] = await columns(w.tenantId.a);
    expect(second!.reason).toBe("Piloto acordado");
    expect(second!.since!.toISOString()).toBe(first!.since!.toISOString());
    expect(await audits()).toHaveLength(2);
  });

  it("DELETE quita la marca y audita; sin marca es idempotente (200, sin auditar)", async () => {
    await put(w.tenantId.a, { reason: REASON }).expect(200);
    const res = await del(w.tenantId.a).expect(200);
    expect(AdminTenantDetailResponseSchema.parse(res.body).data!.complimentary).toBeNull();
    expect(await columns(w.tenantId.a)).toEqual([{ reason: null, since: null }]);
    await del(w.tenantId.a).expect(200);
    expect((await audits()).map((row) => row.action)).toEqual([
      "admin.tenant.complimentary_set",
      "admin.tenant.complimentary_cleared",
    ]);
  });

  it("tenant inexistente: 404 (PUT y DELETE); un id que no es UUID tampoco existe", async () => {
    expect((await put(UNKNOWN, { reason: REASON })).status).toBe(404);
    expect((await del(UNKNOWN)).status).toBe(404);
    expect((await put("no-es-un-uuid", { reason: REASON })).status).toBe(404);
  });

  it("canceled y purged no admiten la marca: 409 INVALID_TRANSITION y nada cambia", async () => {
    for (const status of ["canceled", "purged"]) {
      await w.setTenantStatus("b", status);
      const res = await put(w.tenantId.b, { reason: REASON });
      expect(res.status, status).toBe(409);
      expect(res.body.code).toBe("INVALID_TRANSITION");
      expect(await columns(w.tenantId.b)).toEqual([{ reason: null, since: null }]);
    }
    expect(await audits()).toHaveLength(0);
  });

  it("el cuerpo es estricto: motivo corto, largo, con caracteres de control, ausente o un tenantId de mas se rechazan (422)", async () => {
    for (const body of [
      { reason: "ab" },
      { reason: "x".repeat(201) },
      { reason: "con\u0007control" },
      { reason: "oculto​cero" },
      { reason: "invertido‮adc" },
      {},
      { reason: REASON, tenantId: w.tenantId.b },
      { reason: REASON, since: "2020-01-01T00:00:00.000Z" },
    ]) {
      const res = await put(w.tenantId.a, body);
      expect(res.status, JSON.stringify(body)).toBe(422);
    }
    expect(await columns(w.tenantId.a)).toEqual([{ reason: null, since: null }]);
  });

  it("solo el superadmin: un dueño o un admin de la inmobiliaria no entra (sin sesion 401, con sesion de tenant 403)", async () => {
    await request(w.app).put(url(w.tenantId.a)).send({ reason: REASON }).expect(401);
    for (const user of ["ownerA", "adminA", "agentA"] as const) {
      const put403 = await request(w.app)
        .put(url(w.tenantId.a))
        .set(w.w.as(user))
        .send({ reason: REASON });
      expect([403, 404], user).toContain(put403.status);
      const del403 = await request(w.app).delete(url(w.tenantId.a)).set(w.w.as(user));
      expect([403, 404], user).toContain(del403.status);
    }
    expect(await columns(w.tenantId.a)).toEqual([{ reason: null, since: null }]);
  });

  it("marcar a A no toca a B: ni sus datos ni su estado de bonificacion", async () => {
    const beforeB = await snapshotTenant(w.h.migrator, w.tenantId.b);
    await put(w.tenantId.a, { reason: REASON }).expect(200);
    expect(diffSnapshots(beforeB, await snapshotTenant(w.h.migrator, w.tenantId.b))).toEqual([]);
    expect((await detail(w.tenantId.b)).complimentary).toBeNull();
    const forB = await w.get("ownerB", "/api/v1/billing/overview").expect(200);
    expect(forB.body.data).toEqual({ complimentary: false, plan: null });
  });

  describe("en la base (trigger tenant_protect_columns y CHECK de la 062)", () => {
    it("un contexto de tenant o `system` NO puede escribir la marca (42501), ni sola ni combinada con una columna editable", async () => {
      const client = await w.h.pg.connect("app");
      try {
        for (const ctx of [
          { tenantId: w.tenantId.a },
          { tenantId: w.tenantId.a, role: "system" as const },
        ]) {
          for (const sql of [
            `UPDATE "Tenant" SET "complimentaryReason" = 'Me bonifico solo', "complimentarySince" = now() WHERE "id" = $1`,
            `UPDATE "Tenant" SET "legalName" = 'x', "complimentaryReason" = 'Me bonifico solo', "complimentarySince" = now() WHERE "id" = $1`,
          ]) {
            await inContext(client, ctx, (c) =>
              expectSqlState(c.query(sql, [w.tenantId.a]), "42501"),
            );
          }
        }
        // Y sobre otro tenant, RLS: 0 filas.
        await inContext(client, { tenantId: w.tenantId.a }, async (c) => {
          const other = await c.query(`UPDATE "Tenant" SET "legalName" = 'x' WHERE "id" = $1`, [
            w.tenantId.b,
          ]);
          expect(other.rowCount).toBe(0);
        });
      } finally {
        await client.end();
      }
      expect(await columns(w.tenantId.a)).toEqual([{ reason: null, since: null }]);
    });

    it("el CHECK: las dos nulas o las dos cargadas, y el motivo de 3 a 200 caracteres (23514), tambien para el superadmin", async () => {
      const client = await w.h.pg.connect("app");
      try {
        for (const set of [
          `"complimentaryReason" = 'Demo de SmartBusiness'`,
          `"complimentarySince" = now()`,
          `"complimentaryReason" = 'ab', "complimentarySince" = now()`,
          `"complimentaryReason" = repeat('x', 201), "complimentarySince" = now()`,
        ]) {
          await inContext(client, { role: "superadmin" }, (c) =>
            expectSqlState(
              c.query(`UPDATE "Tenant" SET ${set} WHERE "id" = $1`, [w.tenantId.a]),
              "23514",
            ),
          );
        }
        await inContext(client, { role: "superadmin" }, async (c) => {
          const ok = await c.query(
            `UPDATE "Tenant" SET "complimentaryReason" = 'abc', "complimentarySince" = now() WHERE "id" = $1`,
            [w.tenantId.a],
          );
          expect(ok.rowCount).toBe(1);
        });
      } finally {
        await client.end();
      }
    });
  });
});
