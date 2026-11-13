import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { inContext } from "../../test-utils/db-context.js";
import { startIsolationWorld } from "../../test-utils/isolation-world.js";
import { ensureGeo, ISO_LOCALITY_ID } from "./cases/catalog-cases.js";

/**
 * Backoffice de catalogo (M2-05) · SEC-01, SEC-11/SEC-15 y FUN-08 sobre el cableado real de produccion.
 * Complementa los casos `admin` generados por ruta (`catalog-cases.ts`): aca se verifica lo que SOLO se ve
 * despues de revisar. Aprobar o fusionar un barrio de A NO puede dejar legible el id de A para B, y ningun
 * usuario de un tenant (ningun rol) puede revisar barrios.
 */
const world = await startIsolationWorld();
const { app } = world.buildApp();
const appClient = await world.pg.connect("app");

afterAll(async () => {
  await appClient.end();
  await world.stop();
});

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
type Row = { id: string };

async function pendingOf(tenant: "a" | "b", label: string): Promise<{ id: string; name: string }> {
  await ensureGeo(world);
  const suffix = randomUUID().slice(0, 8);
  const name = `Barrio ${label} ${suffix}`;
  const { rows } = await world.migrator.query<Row>(
    `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId")
     VALUES ($1,$2,$3,'pending_review',$4) RETURNING "id"`,
    [ISO_LOCALITY_ID, `${label.toLowerCase()}-${suffix}`, name, world.seed[tenant].id],
  );
  return { id: rows[0]!.id, name };
}

/** Lo que el tenant B lee de un barrio bajo RLS (rol `app`, `app.tenant_id` = B). */
const readAsB = (id: string) =>
  inContext(
    appClient,
    { tenantId: world.seed.b.id },
    async (client) =>
      (
        await client.query(
          `SELECT "id","reviewStatus","createdByTenantId","aliasOfId" FROM "Neighborhood" WHERE "id" = $1`,
          [id],
        )
      ).rows,
  );

describe("aislamiento · backoffice de catalogo", () => {
  it("SEC-01/FUN-08 · aprobar: B no veia el pendiente de A; despues lo ve aprobado y sin createdByTenantId", async () => {
    const pending = await pendingOf("a", "Aprobado");
    expect(await readAsB(pending.id)).toEqual([]);

    const res = await request(app)
      .post(`/api/v1/admin/catalog/${pending.id}/approve`)
      .set(bearer(world.superadminToken()))
      .send({});
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(world.seed.a.id);

    expect(await readAsB(pending.id)).toEqual([
      { id: pending.id, reviewStatus: "approved", createdByTenantId: null, aliasOfId: null },
    ]);
    const search = await request(app)
      .get("/api/v1/catalog/locations")
      .query({ q: pending.name, kind: "neighborhood" })
      .set(bearer(world.panelToken("b", "owner")));
    expect(search.status).toBe(200);
    expect(search.text).toContain(pending.id);
    expect(search.text).not.toContain(world.seed.a.id);
    expect(search.text).not.toContain(world.seed.a.slug);
  });

  it("SEC-01/FUN-08 · fusionar: el alias queda aprobado y sin createdByTenantId para B; B tampoco ve el id de A buscando el nombre viejo", async () => {
    await ensureGeo(world);
    const target = (
      await world.migrator.query<Row>(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus")
         VALUES ($1,$2,$3,'approved') RETURNING "id"`,
        [
          ISO_LOCALITY_ID,
          `destino-${randomUUID().slice(0, 8)}`,
          `Barrio Destino Fusion ${randomUUID().slice(0, 8)}`,
        ],
      )
    ).rows[0]!.id;
    const source = await pendingOf("a", "Viejo");
    const res = await request(app)
      .post(`/api/v1/admin/catalog/${source.id}/merge`)
      .set(bearer(world.superadminToken()))
      .send({ targetId: target });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(world.seed.a.id);

    expect(await readAsB(source.id)).toEqual([
      { id: source.id, reviewStatus: "approved", createdByTenantId: null, aliasOfId: target },
    ]);
    const search = await request(app)
      .get("/api/v1/catalog/locations")
      .query({ q: source.name, kind: "neighborhood" })
      .set(bearer(world.panelToken("b", "agent")));
    expect(search.text).toContain(target);
    expect(search.text).toContain(source.name); // matchedAlias
    expect(search.text).not.toContain(world.seed.a.id);
    expect(search.text).not.toContain(world.seed.a.slug);
  });

  it("SEC-01 · ningun rol de ningun tenant puede revisar: 403 en las cuatro rutas y los pendientes no cambian", async () => {
    const pending = await pendingOf("b", "Protegido");
    const other = await pendingOf("a", "Otro");
    const calls = [
      (token: string) => request(app).get("/api/v1/admin/catalog/reviews").set(bearer(token)),
      (token: string) =>
        request(app)
          .post(`/api/v1/admin/catalog/${pending.id}/approve`)
          .set(bearer(token))
          .send({}),
      (token: string) =>
        request(app)
          .post(`/api/v1/admin/catalog/${pending.id}/correct`)
          .set(bearer(token))
          .send({ name: "Nombre Cambiado Por Un Tenant" }),
      (token: string) =>
        request(app)
          .post(`/api/v1/admin/catalog/${pending.id}/merge`)
          .set(bearer(token))
          .send({ targetId: other.id }),
    ];
    for (const tenant of ["a", "b"] as const) {
      for (const role of ["owner", "admin", "agent"] as const) {
        for (const call of calls) {
          const res = await call(world.panelToken(tenant, role));
          expect(res.status, `${tenant}/${role}`).toBe(403);
        }
      }
    }
    const { rows } = await world.migrator.query(
      `SELECT "name","reviewStatus","createdByTenantId","aliasOfId" FROM "Neighborhood" WHERE "id" = $1`,
      [pending.id],
    );
    expect(rows).toEqual([
      {
        name: pending.name,
        reviewStatus: "pending_review",
        createdByTenantId: world.seed.b.id,
        aliasOfId: null,
      },
    ]);
  });
});
