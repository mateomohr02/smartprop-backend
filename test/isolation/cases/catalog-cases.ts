import type { IsolationWorld, TenantKey } from "../../../test-utils/isolation-world.js";
import type { ParamFixtures, PanelCase } from "../engine/cases.js";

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
async function ensureGeo(world: IsolationWorld): Promise<void> {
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
  // El alta de A con un nombre parecido a los pendientes: `similar` no puede traer el de B.
  "POST /api/v1/catalog/neighborhoods": {
    kind: "panel",
    params: seedPendings,
    body: { localityId: ISO_LOCALITY_ID, name: ISO_NEW_NEIGHBORHOOD },
    ownStatus: [200, 201],
  },
};
