import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { FAKE_TURNSTILE_TOKENS } from "../../src/integrations/turnstile/index.js";
import { countRows, inContext } from "../../test-utils/db-context.js";
import {
  diffSnapshots,
  snapshotTenant,
  startIsolationWorld,
  type TenantKey,
} from "../../test-utils/isolation-world.js";
import { tenantMarkers } from "./engine/routes-engine.js";

/**
 * CRM DE LEADS (M5-02) · SEC-01, SEC-02, SEC-10, SEC-11, FUN-04. Lo que el motor generico de rutas no cubre: referencias
 * cruzadas (listingId, usuario, lead en el body), el `tenantId` del body del formulario, el mismo email en dos tenants,
 * y las cinco tablas de datos personales contra el rol app, el superadmin y `system` con filas REALES de ambos tenants
 * (la siembra de `seed.ts` les da un contacto, un lead, una consulta, un consentimiento y una visita a cada uno).
 */
const world = await startIsolationWorld();
const { seed, appClient } = world;
const PII_TABLES = ["Contact", "Consent", "Lead", "LeadActivity", "Visit"] as const;
const LEADS_PATH = "/api/v1/public/leads";

afterAll(async () => {
  await world.stop();
});

/** `POST /public/leads` firmado por el sitio de `signWith`, declarando `declare` (por defecto, el mismo). */
function submit(
  signWith: TenantKey,
  fields: Record<string, unknown>,
  declare: TenantKey = signWith,
): request.Test {
  const body = JSON.stringify({
    name: "Visitante Cruzado",
    email: "cruzado@example.com",
    locale: "es",
    consent: true,
    consentTextVersion: 1,
    turnstileToken: FAKE_TURNSTILE_TOKENS.valid,
    ...fields,
  });
  const headers = world.signedHeaders({
    method: "POST",
    url: LEADS_PATH,
    declaredTenantId: seed[declare].id,
    signWith,
    body,
    clientIp: "203.0.113.9",
  });
  return request(world.app)
    .post(LEADS_PATH)
    .set("Content-Type", "application/json")
    .set(headers)
    .send(body);
}

const count = async (table: string, tenant: TenantKey): Promise<number> =>
  countRows(world.migrator, table, `"tenantId" = '${seed[tenant].id}'`);

describe("CRM · tablas de datos personales (SEC-10, SEC-11)", () => {
  it("la siembra les da filas a las cinco en AMBOS tenants (si no, las pruebas de abajo serian vacuas)", async () => {
    for (const table of PII_TABLES) {
      expect(await count(table, "a"), `${table} de A`).toBeGreaterThan(0);
      expect(await count(table, "b"), `${table} de B`).toBeGreaterThan(0);
    }
  });

  it("SEC-10 · sin app.tenant_id el rol app no ve ninguna fila de ninguna de las cinco", async () => {
    for (const table of PII_TABLES) {
      await inContext(appClient, null, async (client) => {
        expect(await countRows(client, table), table).toBe(0);
      });
    }
  });

  it("SEC-11 · el superadmin y `system`, con o sin app.tenant_id, no ven ninguna fila (D20: nunca datos personales)", async () => {
    for (const table of PII_TABLES) {
      for (const ctx of [
        { role: "superadmin" as const },
        { role: "superadmin" as const, tenantId: seed.a.id },
        { role: "superadmin" as const, auditTenantId: seed.a.id },
        { role: "system" as const },
        { role: "system" as const, tenantId: seed.a.id },
      ]) {
        await inContext(appClient, ctx, async (client) => {
          expect(await countRows(client, table), `${table} ${JSON.stringify(ctx)}`).toBe(0);
        });
      }
    }
  });

  it("SEC-11 · el superadmin y `system` tampoco pueden escribirlas", async () => {
    for (const role of ["superadmin", "system"] as const) {
      await inContext(appClient, { role, tenantId: seed.a.id }, async (client) => {
        for (const sql of [
          `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ('${seed.a.id}','X','x-${role}@example.com')`,
          `INSERT INTO "Lead" ("tenantId","contactId","source") VALUES ('${seed.a.id}','${seed.a.contactId}','form')`,
        ]) {
          await expect(client.query(sql), `${role}: ${sql.slice(0, 30)}`).rejects.toMatchObject({
            code: "42501",
          });
          await client.query("ROLLBACK");
          await client.query("BEGIN");
        }
      });
    }
    expect(await count("Contact", "a")).toBe(1);
  });

  it("SEC-10 · con el tenant A, cada tabla trae solo filas de A (y todas las de A)", async () => {
    for (const table of PII_TABLES) {
      await inContext(appClient, { tenantId: seed.a.id }, async (client) => {
        const { rows } = await client.query<{ tenantId: string }>(
          `SELECT "tenantId" FROM "${table}"`,
        );
        expect(rows.length, table).toBe(await count(table, "a"));
        expect(
          rows.every((row) => row.tenantId === seed.a.id),
          table,
        ).toBe(true);
      });
    }
  });
});

describe("CRM · formulario publico (SEC-02, FUN-04)", () => {
  it("un `tenantId` de B en el body del formulario firmado por A se ignora: el lead nace en A y B no cambia", async () => {
    const before = await snapshotTenant(world.migrator, seed.b.id);
    const res = await submit("a", { tenantId: seed.b.id, email: "inyeccion@example.com" });
    expect(res.status, res.text).toBe(201);
    expect(
      await countRows(
        world.migrator,
        "Contact",
        `"emailNorm" = 'inyeccion@example.com' AND "tenantId" = '${seed.a.id}'`,
      ),
    ).toBe(1);
    expect(
      await countRows(
        world.migrator,
        "Contact",
        `"emailNorm" = 'inyeccion@example.com' AND "tenantId" = '${seed.b.id}'`,
      ),
    ).toBe(0);
    expect(diffSnapshots(before, await snapshotTenant(world.migrator, seed.b.id))).toEqual([]);
  });

  it("SEC-02 · firma de A declarando el tenant de B: 401 y no se crea nada en ninguno", async () => {
    const beforeA = await snapshotTenant(world.migrator, seed.a.id);
    const beforeB = await snapshotTenant(world.migrator, seed.b.id);
    const res = await submit("a", { email: "robo@example.com" }, "b");
    expect(res.status).toBe(401);
    expect(diffSnapshots(beforeA, await snapshotTenant(world.migrator, seed.a.id))).toEqual([]);
    expect(diffSnapshots(beforeB, await snapshotTenant(world.migrator, seed.b.id))).toEqual([]);
  });

  it("FUN-04 · el mismo email en dos tenants son dos contactos; cada panel ve solo el suyo y el lead del otro es 404", async () => {
    const email = "compartido@example.com";
    expect((await submit("a", { email, name: "Compartido Uno" })).status).toBe(201);
    expect((await submit("b", { email, name: "Compartido Dos" })).status).toBe(201);
    const contacts = await world.migrator.query<{ tenantId: string; name: string }>(
      `SELECT "tenantId","name" FROM "Contact" WHERE "emailNorm" = $1 ORDER BY "name"`,
      [email],
    );
    expect(Object.fromEntries(contacts.rows.map((row) => [row.tenantId, row.name]))).toEqual({
      [seed.a.id]: "Compartido Uno",
      [seed.b.id]: "Compartido Dos",
    });
    expect(contacts.rows).toHaveLength(2);
    const auth = (tenant: TenantKey) => ({
      Authorization: `Bearer ${world.panelToken(tenant, "owner")}`,
    });
    const listA = await request(world.app).get("/api/v1/leads?q=compartido").set(auth("a"));
    const listB = await request(world.app).get("/api/v1/leads?q=compartido").set(auth("b"));
    expect(listA.text).toContain("Compartido Uno");
    expect(listA.text).not.toContain("Compartido Dos");
    expect(listB.text).toContain("Compartido Dos");
    expect(listB.text).not.toContain("Compartido Uno");
    const idOfB = (listB.body as { data: { items: { id: string }[] } }).data.items[0]!.id;
    expect((await request(world.app).get(`/api/v1/leads/${idOfB}`).set(auth("a"))).status).toBe(
      404,
    );
  });

  it("una publicacion de B en el formulario de A es 422 igual a una inexistente, y no deja contacto en ninguno", async () => {
    const before = await count("Contact", "a");
    const crossed = await submit("a", { listingId: seed.b.listingId, email: "cruce@example.com" });
    const unknown = await submit("a", {
      listingId: "00000000-0000-4000-8000-00000000dead",
      email: "cruce@example.com",
    });
    expect(crossed.status).toBe(422);
    expect(crossed.body).toEqual(unknown.body);
    expect(crossed.text).not.toContain(seed.b.listingId);
    expect(await count("Contact", "a")).toBe(before);
  });
});

describe("CRM · referencias cruzadas desde el panel (SEC-01)", () => {
  const as = (tenant: TenantKey) => ({
    Authorization: `Bearer ${world.panelToken(tenant, "owner")}`,
  });

  it("carga manual y reasignacion con una publicacion o un usuario de B: 422 sin repetir sus ids, y B no cambia", async () => {
    const before = await snapshotTenant(world.migrator, seed.b.id);
    const manual = (extra: object) =>
      request(world.app)
        .post("/api/v1/leads")
        .set(as("a"))
        .send({
          name: "Cruce Manual",
          phone: "0343 15 123 0000",
          source: "manual_phone",
          ...extra,
        });
    for (const extra of [{ listingId: seed.b.listingId }, { assignedUserId: seed.b.agentId }]) {
      const res = await manual(extra);
      expect(res.status, JSON.stringify(extra)).toBe(422);
      expect(res.text).not.toContain(seed.b.listingId);
      expect(res.text).not.toContain(seed.b.agentId);
    }
    for (const body of [{ listingId: seed.b.listingId }, { assignedUserId: seed.b.agentId }]) {
      const res = await request(world.app)
        .put(`/api/v1/leads/${seed.a.leadId}`)
        .set(as("a"))
        .send(body);
      expect(res.status, JSON.stringify(body)).toBe(422);
    }
    expect(diffSnapshots(before, await snapshotTenant(world.migrator, seed.b.id))).toEqual([]);
    // Nada de lo anterior toco el lead de A.
    const { rows } = await world.migrator.query<{ listingId: string; assignedUserId: string }>(
      `SELECT "listingId","assignedUserId" FROM "Lead" WHERE "id" = $1`,
      [seed.a.leadId],
    );
    expect(rows[0]!.listingId).toBe(seed.a.listingId);
    expect(rows[0]!.assignedUserId).toBe(seed.a.agentId);
  });

  it("ningun listado, detalle ni agenda de A trae datos de B (nombres, emails, mensajes, ids)", async () => {
    const markers = tenantMarkers(world, "b");
    for (const url of [
      "/api/v1/leads",
      "/api/v1/leads?q=reservada",
      "/api/v1/leads?q=persona-reservada",
      "/api/v1/visits",
      `/api/v1/leads/${seed.a.leadId}`,
    ]) {
      const res = await request(world.app).get(url).set(as("a"));
      expect(res.status, url).toBe(200);
      expect(
        markers.filter((marker) => res.text.includes(marker)),
        url,
      ).toEqual([]);
      expect(res.text, url).toContain(url.includes("/leads/") ? seed.a.contactName : "A");
    }
    // Y la busqueda por el nombre exacto de B no encuentra nada en A.
    const search = await request(world.app)
      .get(`/api/v1/leads?q=${encodeURIComponent(seed.b.contactName)}`)
      .set(as("a"));
    expect((search.body as { data: { total: number } }).data.total).toBe(0);
  });

  it("una visita sobre un lead de A con un agente de B es 422; el detalle de A solo muestra visitas de A", async () => {
    const res = await request(world.app)
      .post("/api/v1/visits")
      .set(as("a"))
      .send({
        leadId: seed.a.leadId,
        scheduledAt: new Date(world.clock.now().getTime() + 86_400_000).toISOString(),
        agentId: seed.b.agentId,
      });
    expect(res.status).toBe(422);
    const detail = await request(world.app).get(`/api/v1/leads/${seed.a.leadId}`).set(as("a"));
    expect(detail.text).toContain(seed.a.visitId);
    expect(detail.text).not.toContain(seed.b.visitId);
  });
});
