import { randomUUID } from "node:crypto";
import request from "supertest";
import {
  diffSnapshots,
  snapshotTenant,
  type IsolationWorld,
  type TenantKey,
} from "../../../test-utils/isolation-world.js";
import type { CustomCase, PanelCase, ParamFixtures } from "../engine/cases.js";
import { tenantMarkers } from "../engine/routes-engine.js";
import { ensureGeo, ISO_LOCALITY_ID } from "./catalog-cases.js";

/**
 * Casos de aislamiento de los modulos `property` y `listing` (M3-03, SEC-01 y FUN-08). Inmuebles y
 * publicaciones son datos de tenant: un usuario de A que pide el recurso de B recibe 404 identico al de un id
 * inexistente (nunca 403), los listados no traen filas de B, las escrituras sobre recursos de B responden 404
 * y dejan a B intacto. El motor generico (`runPanelCase`) hace ademas 401/403 por rol, token con `tid`
 * manipulado y `tenantId` inyectado por query, header y body.
 *
 * Notas del motor: la llamada de control corre UNA VEZ POR ROL con los mismos ids propios; las rutas que
 * consumen el recurso (DELETE, transicion) aceptan por eso tambien 404/409 en los roles siguientes. Lo que
 * prueba el aislamiento es la comparacion recurso-de-B contra id-inexistente, que no depende de eso.
 */

/** Id fijo de un tipo de inmueble propio de la suite (el body de un caso es estatico). */
export const ISO_PROPERTY_TYPE_ID = "5a5a0000-0000-4000-8000-0000000000b1";

type Row = { id: string };

async function ensureCatalog(world: IsolationWorld): Promise<void> {
  await ensureGeo(world);
  await world.migrator.query(
    `INSERT INTO "PropertyType" ("id","slug","name") VALUES ($1,'iso-tipo-inventario','Tipo de aislamiento')
     ON CONFLICT DO NOTHING`,
    [ISO_PROPERTY_TYPE_ID],
  );
}

/** Body valido del alta y del reemplazo de un inmueble (ids fijos del catalogo de la suite). */
const PROPERTY_BODY = {
  propertyTypeId: ISO_PROPERTY_TYPE_ID,
  localityId: ISO_LOCALITY_ID,
  address: "Calle de Aislamiento 100",
  showExactLocation: false,
  amenityIds: [],
  roomDetails: [],
};

/** Inmueble y borrador de un tenant, creados como `migrator`: el caso los consume (borrar, etc.). */
async function freshDraft(
  world: IsolationWorld,
  tenant: TenantKey,
): Promise<{ propertyId: string; listingId: string }> {
  const tenantId = world.seed[tenant].id;
  const { rows: property } = await world.migrator.query<Row>(
    `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,$3) RETURNING "id"`,
    [tenantId, world.seed.catalog.propertyTypeId, `Calle Fresca ${randomUUID().slice(0, 8)}`],
  );
  const { rows: listing } = await world.migrator.query<Row>(
    `INSERT INTO "Listing" ("tenantId","propertyId","operation","status","priceCurrency")
     VALUES ($1,$2,'sale','draft','USD') RETURNING "id"`,
    [tenantId, property[0]!.id],
  );
  return { propertyId: property[0]!.id, listingId: listing[0]!.id };
}

const seeded = (world: IsolationWorld, key: "propertyId" | "listingId"): ParamFixtures => ({
  id: { own: world.seed.a[key], foreign: world.seed.b[key] },
});

const propertyParams = async (world: IsolationWorld): Promise<ParamFixtures> => {
  await ensureCatalog(world);
  return seeded(world, "propertyId");
};

const freshParams =
  (key: "propertyId" | "listingId") =>
  async (world: IsolationWorld): Promise<ParamFixtures> => {
    const own = await freshDraft(world, "a");
    const foreign = await freshDraft(world, "b");
    return { id: { own: own[key], foreign: foreign[key] } };
  };

/** Inmuebles SIN publicaciones (un inmueble con publicaciones no se puede eliminar: 409). */
const freshBareProperties = async (world: IsolationWorld): Promise<ParamFixtures> => {
  const bare = async (tenant: TenantKey): Promise<string> => {
    const { rows } = await world.migrator.query<Row>(
      `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,$3) RETURNING "id"`,
      [
        world.seed[tenant].id,
        world.seed.catalog.propertyTypeId,
        `Calle Sola ${randomUUID().slice(0, 8)}`,
      ],
    );
    return rows[0]!.id;
  };
  return { id: { own: await bare("a"), foreign: await bare("b") } };
};

/**
 * Inmueble y publicacion PUBLICADA y publicable (matricula del tenant, foto de portada con texto alternativo,
 * titulo y descripcion largos, localidad y precio). Editar un inmueble o una publicacion publicados corre
 * `validatePublishable`: el sembrado de M3-02 (sin matricula ni foto con texto) no lo cumple, asi que estos
 * casos usan los suyos. Se crean como `migrator`; la publicacion nace borrador y se publica con UPDATE.
 */
async function freshPublished(
  world: IsolationWorld,
  tenant: TenantKey,
): Promise<{ propertyId: string; listingId: string }> {
  await ensureCatalog(world);
  const tenantId = world.seed[tenant].id;
  await world.migrator.query(`UPDATE "Tenant" SET "brokerLicense" = 'CPI 9999' WHERE "id" = $1`, [
    tenantId,
  ]);
  const { rows: property } = await world.migrator.query<Row>(
    `INSERT INTO "Property" ("tenantId","propertyTypeId","localityId","address") VALUES ($1,$2,$3,$4) RETURNING "id"`,
    [
      tenantId,
      world.seed.catalog.propertyTypeId,
      ISO_LOCALITY_ID,
      `Calle Publicada ${randomUUID().slice(0, 8)}`,
    ],
  );
  const propertyId = property[0]!.id;
  await world.migrator.query(
    `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position","altByLocale")
     VALUES ($1,$2,'image',$3,0,'{"es":"Frente de la casa"}'::jsonb)`,
    [tenantId, propertyId, `smartprop/${tenantId}/properties/${propertyId}/foto_1`],
  );
  const { rows: listing } = await world.migrator.query<Row>(
    `INSERT INTO "Listing" ("tenantId","propertyId","operation","status","priceAmount","priceCurrency")
     VALUES ($1,$2,'sale','draft',14500000,'USD') RETURNING "id"`,
    [tenantId, propertyId],
  );
  const listingId = listing[0]!.id;
  await world.migrator.query(
    `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title","description")
     VALUES ($1,$2,'es',$3,'Casa publicada de aislamiento','Una descripcion lo bastante larga para cumplir el minimo de publicacion del sitio.')`,
    [tenantId, listingId, `casa-aislamiento-${randomUUID().slice(0, 8)}`],
  );
  await world.migrator.query(
    `UPDATE "Listing" SET "status" = 'published', "publishedAt" = now() WHERE "id" = $1`,
    [listingId],
  );
  return { propertyId, listingId };
}

const publishedParams =
  (key: "propertyId" | "listingId") =>
  async (world: IsolationWorld): Promise<ParamFixtures> => {
    const own = await freshPublished(world, "a");
    const foreign = await freshPublished(world, "b");
    return { id: { own: own[key], foreign: foreign[key] } };
  };

const LISTING_UPDATE = {
  priceAmount: 15_000_000,
  priceCurrency: "USD",
  priceVisible: true,
  isFeatured: false,
};

/**
 * `POST /listings` no tiene el recurso en la URL sino en el body (`propertyId`): caso propio. Con el token de
 * A: (1) el inmueble propio se acepta; (2) el inmueble de B responde 404 identico al de un id inexistente y B
 * no cambia; (3) `tenantId`, `id` y `status` del body se ignoran.
 */
const createListingCase: CustomCase = {
  kind: "custom",
  covers: ["SEC-01", "FUN-08"],
  async run(world, route) {
    const out: string[] = [];
    const key = `${route.method.toUpperCase()} ${route.path}`;
    const own = await freshDraft(world, "a");
    const token = world.panelToken("a", "owner");
    const post = (body: object, auth = true) => {
      const req = request(world.app).post(route.path);
      return (auth ? req.set("Authorization", `Bearer ${token}`) : req).send(body);
    };
    const base = {
      operation: "temporary",
      priceAmount: 1000,
      priceCurrency: "USD",
      translations: [{ locale: "es", title: "Aviso de aislamiento", description: "" }],
    };

    if ((await post({ ...base, propertyId: own.propertyId }, false)).status !== 401) {
      out.push(`${key}: sin token no respondio 401`);
    }
    const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);

    const ok = await post({ ...base, propertyId: own.propertyId });
    if (ok.status !== 201)
      out.push(`${key}: el inmueble propio respondio ${ok.status}, se esperaba 201`);
    const leaked = tenantMarkers(world, "b").filter((marker) => ok.text.includes(marker));
    if (leaked.length > 0)
      out.push(`${key}: la respuesta propia contiene datos de B: ${leaked.join(", ")}`);

    const foreign = await post({ ...base, propertyId: world.seed.b.propertyId });
    const missing = await post({ ...base, propertyId: randomUUID() });
    const shape = (res: request.Response) =>
      JSON.stringify({ status: res.status, message: res.body?.message, code: res.body?.code });
    if (foreign.status !== 404) {
      out.push(`${key}: inmueble de B respondio ${foreign.status}, se esperaba 404 (nunca 403)`);
    }
    if (shape(foreign) !== shape(missing)) {
      out.push(`${key}: el inmueble de B se distingue de uno inexistente`);
    }
    if (foreign.text.includes(world.seed.b.propertyId)) {
      out.push(`${key}: la respuesta repite el id del inmueble de B`);
    }

    // Un tenantId de B en el body no mueve el recurso a B.
    const injected = await post({
      ...base,
      operation: "rent",
      propertyId: own.propertyId,
      tenantId: world.seed.b.id,
      id: randomUUID(),
      status: "published",
    });
    if (injected.status === 201) {
      const { rows } = await world.migrator.query<{ tenantId: string; status: string }>(
        `SELECT "tenantId","status" FROM "Listing" WHERE "id" = $1`,
        [injected.body?.data?.id],
      );
      if (rows[0]?.tenantId !== world.seed.a.id || rows[0]?.status !== "draft") {
        out.push(`${key}: el body pudo fijar el tenant o el estado de la publicacion`);
      }
    }

    const changed = diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id));
    if (changed.length > 0)
      out.push(`${key}: el tenant B CAMBIO tras los requests de A: ${changed.join(", ")}`);
    return out;
  },
};

export const INVENTORY_CASES: Record<string, PanelCase | CustomCase> = {
  // Listados: la fila propia aparece (control no vacuo) y ninguna de B.
  "GET /api/v1/properties": {
    kind: "panel",
    expectOwnMarkers: (world) => [world.seed.a.propertyId],
  },
  "GET /api/v1/listings": {
    kind: "panel",
    expectOwnMarkers: (world) => [world.seed.a.listingId],
  },
  "POST /api/v1/properties": {
    kind: "panel",
    params: async (world) => {
      await ensureCatalog(world);
      return {};
    },
    body: PROPERTY_BODY,
    ownStatus: [201],
  },
  "GET /api/v1/properties/:id": { kind: "panel", params: propertyParams },
  "PUT /api/v1/properties/:id": {
    kind: "panel",
    params: publishedParams("propertyId"),
    body: PROPERTY_BODY,
    ownStatus: [200],
  },
  // Owner y admin: el primero lo borra y el segundo ya no lo encuentra (404). Lo que prueba el aislamiento es
  // recurso-de-B contra id-inexistente, identicos.
  "DELETE /api/v1/properties/:id": {
    kind: "panel",
    params: freshBareProperties,
    ownStatus: [200, 404],
  },
  "POST /api/v1/properties/:id/duplicate": {
    kind: "panel",
    params: propertyParams,
    body: {},
    ownStatus: [201],
  },
  "POST /api/v1/listings": createListingCase,
  "GET /api/v1/listings/:id": {
    kind: "panel",
    params: async (world) => seeded(world, "listingId"),
  },
  "PUT /api/v1/listings/:id": {
    kind: "panel",
    params: publishedParams("listingId"),
    body: LISTING_UPDATE,
    ownStatus: [200],
  },
  "DELETE /api/v1/listings/:id": {
    kind: "panel",
    params: freshParams("listingId"),
    ownStatus: [200, 404],
  },
  // published -> paused: el primer rol lo logra; los siguientes reciben 409 (ya esta pausada).
  "POST /api/v1/listings/:id/transition": {
    kind: "panel",
    params: async (world) => seeded(world, "listingId"),
    body: { to: "paused" },
    ownStatus: [200, 409],
  },
};
