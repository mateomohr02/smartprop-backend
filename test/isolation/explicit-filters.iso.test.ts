import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSequelize } from "../../src/db/sequelize.js";
import { createListingRepository } from "../../src/db/repositories/listing.repository.js";
import { createPropertyRepository } from "../../src/db/repositories/property.repository.js";
import { createWorkerMaintenanceRepository } from "../../src/db/repositories/worker-maintenance.repository.js";
import { createDefaultCatalogReferenceRegistry } from "../../src/modules/catalog/catalog-references.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import { startIsolationWorld } from "../../test-utils/isolation-world.js";
import { CRON_CASES } from "./cases/job-cases.js";

/**
 * SEC-01 / SEC-09 · SEGUNDA CAPA (filtro explicito por tenant) INDEPENDIENTE DE RLS (M3-07).
 *
 * Defensa en profundidad: el codigo filtra por `tenantId` (capa 2) y Postgres lo vuelve a exigir con RLS (capa 3).
 * Con RLS activo, quitar el filtro explicito de una consulta no cambia ningun resultado, asi que las pruebas por
 * ruta o por job NO pueden ver ese defecto (mutaciones M3c y M4 de M3-07: sobrevivian). Esta prueba apaga la
 * capa 3 a proposito: ejecuta las consultas SQL de los repositorios de M3 con el rol `migrator` (BYPASSRLS) pero
 * con el MISMO contexto de tenant (`app.tenant_id` = A), y exige que, sin RLS, igual no aparezca ni se toque
 * una fila de B. Si alguien quita el `tenantId` de un listado, de la reasignacion de barrios o del barrido de
 * huerfanos, esta prueba falla aunque RLS siga protegiendo.
 */
const world = await startIsolationWorld();
const bypass = createSequelize(world.pg.migratorUri, { poolMax: 2 });

const listingRepository = createListingRepository(bypass);
const propertyRepository = createPropertyRepository(bypass);
const maintenance = createWorkerMaintenanceRepository(bypass);

beforeAll(async () => {
  // La prueba solo vale si el rol de esta conexion NO esta sujeto a RLS.
  const [role] = (await bypass.query(
    `SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user`,
  )) as [Array<{ rolbypassrls: boolean }>, unknown];
  expect(role[0]?.rolbypassrls, "la conexion del test debe saltear RLS (BYPASSRLS)").toBe(true);
});

afterAll(async () => {
  await bypass.close();
  await world.stop();
});

const { a, b } = world.seed;
const asA = <T>(fn: () => Promise<T>): Promise<T> => withTenantContext(bypass, a.id, fn);

describe("aislamiento · filtro explícito por tenant con RLS neutralizado (capa 2)", () => {
  it("SEC-01 · el listado de publicaciones filtra por tenant en la consulta, no solo por RLS", async () => {
    const all = await world.migrator.query<{ id: string }>(`SELECT "id" FROM "Listing"`);
    expect(
      all.rows.map((row) => row.id),
      "el escenario tiene publicaciones de A y de B",
    ).toEqual(expect.arrayContaining([a.listingId, b.listingId]));
    const result = await asA(() =>
      listingRepository.search({
        sorts: [{ field: "updatedAt", dir: "desc" }],
        filters: {},
        timeZone: "UTC",
        now: new Date("2026-11-23T12:00:00Z"),
        visits: { from: "2026-10-25", to: "2026-11-23", open: [] },
        limit: 100,
        offset: 0,
      }),
    );
    expect(result.rows.map((row) => row.id)).toContain(a.listingId);
    expect(result.rows.map((row) => row.id)).not.toContain(b.listingId);
    expect(result.total).toBe(result.rows.length);
    expect(result.rows.every((row) => row.id !== b.listingId)).toBe(true);
  });

  it("SEC-01 · el listado de inmuebles filtra por tenant en la consulta, no solo por RLS", async () => {
    const result = await asA(() =>
      propertyRepository.search({ sort: "updatedAt", order: "desc", limit: 100, offset: 0 }),
    );
    expect(result.rows.map((row) => row.id)).toContain(a.propertyId);
    expect(result.rows.map((row) => row.id)).not.toContain(b.propertyId);
    expect(result.total).toBe(result.rows.length);
  });

  it("SEC-09 · barrido de huérfanos: solo se consideran registrados los archivos del propio tenant", async () => {
    const media = await world.migrator.query<{ tenantId: string; cloudinaryId: string }>(
      `SELECT "tenantId","cloudinaryId" FROM "PropertyMedia" WHERE "tenantId" = ANY($1::uuid[])`,
      [[a.id, b.id]],
    );
    const idOf = (tenantId: string): string =>
      media.rows.find((r) => r.tenantId === tenantId)!.cloudinaryId;
    const registered = await asA(() =>
      maintenance.registeredCloudinaryIds(a.id, [idOf(a.id), idOf(b.id)]),
    );
    expect([...registered]).toEqual([idOf(a.id)]);
  });

  it("SEC-09 · revalidación: las publicaciones de un inmueble ajeno no cuentan como públicas de A", async () => {
    await world.migrator.query(
      `UPDATE "Listing" SET "status" = 'published' WHERE "id" = ANY($1::uuid[])`,
      [[a.listingId, b.listingId]],
    );
    const result = await asA(() =>
      maintenance.propertiesWithPublicListings(a.id, [a.propertyId, b.propertyId]),
    );
    expect(result).toEqual([a.propertyId]);
  });

  it("SEC-09 · reasignación de barrios: la consulta del UPDATE solo toca filas del tenant en proceso", async () => {
    await CRON_CASES["catalog-reassign"]!.prepare!(world); // A y B apuntan a un barrio alias
    const references = createDefaultCatalogReferenceRegistry().tenantReferences();
    expect(references.length).toBeGreaterThan(0);
    const moved: string[] = [];
    for (const reference of references) {
      moved.push(...(await asA(() => maintenance.reassignAliasedNeighborhoods(a.id, reference))));
    }
    expect(moved).toContain(a.propertyId);
    expect(moved).not.toContain(b.propertyId);
    const { rows } = await world.migrator.query<{ tenantId: string; alias: boolean }>(
      `SELECT p."tenantId", (n."aliasOfId" IS NOT NULL) AS alias
       FROM "Property" p JOIN "Neighborhood" n ON n."id" = p."neighborhoodId"
       WHERE p."id" = ANY($1::uuid[])`,
      [[a.propertyId, b.propertyId]],
    );
    const byTenant = Object.fromEntries(rows.map((row) => [row.tenantId, row.alias]));
    expect(byTenant[a.id], "A se reasigno").toBe(false);
    expect(byTenant[b.id], "B sigue en el alias: la reasignacion de A no lo toco").toBe(true);
  });
});
