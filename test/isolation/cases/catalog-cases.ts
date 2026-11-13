import { randomUUID } from "node:crypto";
import type { IsolationWorld, TenantKey } from "../../../test-utils/isolation-world.js";
import { tenantMarkers } from "../engine/routes-engine.js";
import type { AdminCase, ParamFixtures, PanelCase } from "../engine/cases.js";

/**
 * Casos de aislamiento del modulo `catalog` (M2-04, SEC-01 y FUN-08). Los catalogos son GLOBALES, pero los
 * barrios `pending_review` son de su tenant creador (D9, ampliacion del 2026-11-12): un pendiente de B no
 * debe aparecer jamas en lo que A recibe, ni en la busqueda ni en `similar` del alta.
 *
 * El motor generico (`runPanelCase`) hace el resto: 401 sin token, tenantId inyectado por query, header y
 * body se ignora, nada de B en las respuestas de A y B intacto tras los requests de A. Como esas rutas no
 * tienen un recurso por ID, los casos usan `params` para dos cosas: SEMBRAR (geografia con ids fijos y los
 * pendientes de A y de B) y publicar como "ids ajenos" los textos de B (su nombre y su id) para que el
 * motor los busque en cada respuesta de A.
 */

/** Ids fijos: el body de un caso es estatico, asi que la localidad tiene que tener un id conocido. */
export const ISO_LOCALITY_ID = "5a5a0000-0000-4000-8000-000000000004";

const A_PENDING = "Barrio Reservado Aislamiento Alfa";
const B_PENDING = "Barrio Reservado Aislamiento Beta";
export const ISO_NEW_NEIGHBORHOOD = "Barrio Nuevo Aislamiento Alfa";

type Row = { id: string };

/** Pais, provincia, departamento y localidad minimos (como `migrator`, que ignora RLS). Idempotente. */
export async function ensureGeo(world: IsolationWorld): Promise<void> {
  const q = async <T extends object = Row>(sql: string, params: unknown[] = []): Promise<T[]> =>
    (await world.migrator.query<T>(sql, params)).rows;
  await q(
    `INSERT INTO "Country" ("code","name") VALUES ('AR','Argentina') ON CONFLICT ("code") DO NOTHING`,
  );
  const [country] = await q(`SELECT "id" FROM "Country" WHERE "code" = 'AR'`);
  await q(
    `INSERT INTO "Province" ("countryId","externalSource","externalId","slug","name")
     VALUES ($1,'georef','iso-30','iso-entre-rios','Entre Ríos') ON CONFLICT DO NOTHING`,
    [country!.id],
  );
  const [province] = await q(
    `SELECT "id" FROM "Province" WHERE "externalSource" = 'georef' AND "externalId" = 'iso-30'`,
  );
  await q(
    `INSERT INTO "Department" ("provinceId","externalSource","externalId","slug","name")
     VALUES ($1,'georef','iso-30113','iso-parana','Paraná') ON CONFLICT DO NOTHING`,
    [province!.id],
  );
  const [department] = await q(
    `SELECT "id" FROM "Department" WHERE "externalSource" = 'georef' AND "externalId" = 'iso-30113'`,
  );
  await q(
    `INSERT INTO "Locality" ("id","departmentId","externalSource","externalId","slug","name")
     VALUES ($1,$2,'georef','iso-30113010','iso-oro-verde','Oro Verde') ON CONFLICT DO NOTHING`,
    [ISO_LOCALITY_ID, department!.id],
  );
}

/** Barrio pendiente del tenant (como `migrator`). Idempotente por tenant y nombre. */
async function ensurePending(
  world: IsolationWorld,
  tenant: TenantKey,
  name: string,
  slug: string,
): Promise<string> {
  const tenantId = world.seed[tenant].id;
  await world.migrator.query(
    `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId")
     VALUES ($1,$2,$3,'pending_review',$4) ON CONFLICT DO NOTHING`,
    [ISO_LOCALITY_ID, slug, name, tenantId],
  );
  const { rows } = await world.migrator.query<Row>(
    `SELECT "id" FROM "Neighborhood" WHERE "createdByTenantId" = $1 AND "slug" = $2`,
    [tenantId, slug],
  );
  return rows[0]!.id;
}

/**
 * Siembra y devuelve los "ids ajenos" extra: el nombre y el id del pendiente de B. Los `own` no se usan
 * (la ruta no tiene parametros); el motor solo lee `foreign` como marcadores a buscar en las respuestas de A.
 */
async function seedPendings(world: IsolationWorld): Promise<ParamFixtures> {
  await ensureGeo(world);
  await ensurePending(world, "a", A_PENDING, "barrio-reservado-aislamiento-alfa");
  const pendingB = await ensurePending(world, "b", B_PENDING, "barrio-reservado-aislamiento-beta");
  return {
    pendingBName: { own: A_PENDING, foreign: B_PENDING },
    pendingBId: { own: ISO_LOCALITY_ID, foreign: pendingB },
  };
}

export const CATALOG_CASES: Record<string, PanelCase> = {
  // "Reservado Aislamiento" coincide con los pendientes de A y de B: si el de B se filtra, aparece.
  "GET /api/v1/catalog/locations": {
    kind: "panel",
    params: seedPendings,
    query: { q: "Barrio Reservado Aislamiento", kind: "neighborhood", limit: "50" },
    expectOwnMarkers: () => [A_PENDING],
  },
  // El alta de A con un nombre parecido a los pendientes: `similar` no puede traer el de B. La respuesta
  // de control (201 la primera vez, 200 con el barrio ya existente despues) siempre trae el barrio propio.
  "POST /api/v1/catalog/neighborhoods": {
    kind: "panel",
    params: seedPendings,
    body: { localityId: ISO_LOCALITY_ID, name: ISO_NEW_NEIGHBORHOOD },
    ownStatus: [200, 201],
    expectOwnMarkers: () => [ISO_NEW_NEIGHBORHOOD],
  },
};

/* ------------------------------------------------------------------------------------------------
 * Backoffice de catalogo (M2-05, FUN-08, SEC-01/SEC-11/SEC-15). El superadmin ve los pendientes de TODOS
 * los tenants, pero de cada tenant solo el slug del creador: ni su id, ni emails, ni razon social, ni
 * datos de usuarios. Los tokens de un tenant no sirven en /admin (403, lo comprueba el motor).
 * ---------------------------------------------------------------------------------------------- */

/** Destino aprobado de la fusion (id fijo: el body de un caso es estatico). */
export const ISO_MERGE_TARGET_ID = "5a5a0000-0000-4000-8000-0000000000a1";
const ISO_MERGE_TARGET_NAME = "Barrio Destino Aislamiento";
/** Nombre al que el caso `correct` renombra el pendiente. */
export const ISO_CORRECTED_NAME = "Barrio Corregido Aislamiento";

/** Pendiente del tenant con nombre y slug irrepetibles (el caso lo consume: aprobar/corregir/fusionar). */
async function freshPending(world: IsolationWorld, tenant: TenantKey, label: string) {
  const suffix = randomUUID().slice(0, 8);
  const name = `Barrio ${label} ${suffix}`;
  const { rows } = await world.migrator.query<Row>(
    `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId")
     VALUES ($1,$2,$3,'pending_review',$4) RETURNING "id"`,
    [ISO_LOCALITY_ID, `${label.toLowerCase()}-${suffix}`, name, world.seed[tenant].id],
  );
  return { id: rows[0]!.id, name };
}

/** Nada de un tenant puede salir en el backoffice salvo el slug: ids, emails, nombres de usuarios, hashes. */
const forbidTenantData = (world: IsolationWorld): string[] => [
  ...tenantMarkers(world, "a"),
  ...tenantMarkers(world, "b"),
];

export const CATALOG_ADMIN_CASES: Record<string, AdminCase> = {
  // Los pendientes de A y de B aparecen (con su slug) y de ellos no sale nada mas.
  "GET /api/v1/admin/catalog/reviews": {
    kind: "admin",
    params: async (world) => {
      await seedPendings(world);
      return {};
    },
    query: { pageSize: "100" },
    expectMarkers: (world) => [A_PENDING, B_PENDING, world.seed.a.slug, world.seed.b.slug],
    forbidMarkers: forbidTenantData,
  },
  "POST /api/v1/admin/catalog/:id/approve": {
    kind: "admin",
    params: async (world) => {
      await ensureGeo(world);
      return { id: (await freshPending(world, "a", "Aprobar")).id };
    },
    body: {},
    ownStatus: [200],
    expectMarkers: () => ["approved"],
    forbidMarkers: forbidTenantData,
  },
  "POST /api/v1/admin/catalog/:id/correct": {
    kind: "admin",
    params: async (world) => {
      await ensureGeo(world);
      return { id: (await freshPending(world, "b", "Corregir")).id };
    },
    body: { name: ISO_CORRECTED_NAME },
    ownStatus: [200],
    expectMarkers: () => [ISO_CORRECTED_NAME, "pending_review"],
    forbidMarkers: forbidTenantData,
  },
  "POST /api/v1/admin/catalog/:id/merge": {
    kind: "admin",
    params: async (world) => {
      await ensureGeo(world);
      await world.migrator.query(
        `INSERT INTO "Neighborhood" ("id","localityId","slug","name","reviewStatus")
         VALUES ($1,$2,'barrio-destino-aislamiento',$3,'approved') ON CONFLICT DO NOTHING`,
        [ISO_MERGE_TARGET_ID, ISO_LOCALITY_ID, ISO_MERGE_TARGET_NAME],
      );
      return { id: (await freshPending(world, "b", "Fusionar")).id };
    },
    body: { targetId: ISO_MERGE_TARGET_ID },
    ownStatus: [200],
    expectMarkers: () => [ISO_MERGE_TARGET_ID],
    forbidMarkers: forbidTenantData,
  },
};
