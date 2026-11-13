import type { UserRole } from "@smartprop/shared";
import request from "supertest";
import type { AuthHarness } from "./auth-harness.js";
import { ensureSessions } from "./sessions.js";

/**
 * Mundo de las pruebas de inventario (M3-03): dos tenants (A y B) sobre el harness de auth, con usuarios de cada
 * rol, geografia minima, catalogos y atajos HTTP. Todo corre contra Postgres real con RLS (rol `app`); el rol
 * `migrator` solo siembra y lee el estado.
 */

export type UserKey = "ownerA" | "adminA" | "agentA" | "inactiveA" | "ownerB" | "agentB";
export type TenantKey = "a" | "b";

export const UUID_NOT_FOUND = "00000000-0000-4000-8000-00000000dead";

export interface InventoryWorld {
  h: AuthHarness;
  tenantId: Record<TenantKey, string>;
  userId: Record<UserKey, string>;
  geo: { localityId: string; otherLocalityId: string };
  catalog: {
    propertyTypeId: string;
    otherPropertyTypeId: string;
    amenityId: string;
    otherAmenityId: string;
    roomTypeId: string;
    otherRoomTypeId: string;
  };
  /** Token de acceso del usuario, firmado con el reloj actual (volver a pedirlo si se mueve el reloj). */
  token(user: UserKey): string;
  as(user: UserKey): { Authorization: string };
  q<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  get(user: UserKey, url: string): request.Test;
  post(user: UserKey, url: string, body?: object): request.Test;
  put(user: UserKey, url: string, body?: object): request.Test;
  del(user: UserKey, url: string): request.Test;
  propertyBody(overrides?: Record<string, unknown>): Record<string, unknown>;
  listingBody(propertyId: string, overrides?: Record<string, unknown>): Record<string, unknown>;
  createProperty(user: UserKey, overrides?: Record<string, unknown>): Promise<string>;
  createListing(
    user: UserKey,
    propertyId: string,
    overrides?: Record<string, unknown>,
  ): Promise<string>;
  /** Agrega una foto (como `migrator`) con la carpeta que exige la base. Devuelve el id del medio. */
  addImage(
    tenant: TenantKey,
    propertyId: string,
    options?: { position?: number; alt?: Record<string, string> },
  ): Promise<string>;
  setLicense(tenant: TenantKey, license: string | null): Promise<void>;
  /** Un inmueble con borrador listo para publicar (matricula, foto con texto alternativo, textos largos). */
  publishableListing(
    user: UserKey,
    tenant?: TenantKey,
  ): Promise<{ propertyId: string; listingId: string }>;
  insertNeighborhood(input: {
    localityId: string;
    name: string;
    slug: string;
    status: "approved" | "pending_review";
    tenant?: TenantKey;
  }): Promise<string>;
}

const TITLE = "Casa luminosa con patio y pileta";
const DESCRIPTION =
  "Hermosa casa de tres dormitorios con patio, pileta y cochera cubierta, ubicada en una zona tranquila y bien comunicada.";

const USER_ROW: Record<UserKey, { tenant: TenantKey; role: UserRole; active: boolean }> = {
  ownerA: { tenant: "a", role: "owner", active: true },
  adminA: { tenant: "a", role: "admin", active: true },
  agentA: { tenant: "a", role: "agent", active: true },
  inactiveA: { tenant: "a", role: "agent", active: false },
  ownerB: { tenant: "b", role: "owner", active: true },
  agentB: { tenant: "b", role: "agent", active: true },
};

/** Prepara el mundo sobre una base recien sembrada (`h.reset()` antes, en cada prueba). */
export async function prepareInventoryWorld(h: AuthHarness): Promise<InventoryWorld> {
  const { migrator, seed } = h;
  const q = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> => (await migrator.query(sql, params)).rows as T[];
  const one = async (sql: string, params: unknown[] = []): Promise<string> =>
    (await q<{ id: string }>(sql, params))[0]!.id;

  const tenantId: Record<TenantKey, string> = { a: seed.a.id, b: seed.b.id };
  const userId = {
    ownerA: seed.a.ownerId,
    agentA: seed.a.agentId,
    ownerB: seed.b.ownerId,
    agentB: seed.b.agentId,
  } as Record<UserKey, string>;
  for (const key of ["adminA", "inactiveA"] as const) {
    const row = USER_ROW[key];
    userId[key] = await one(
      `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash","isActive")
       VALUES ($1,$2,$3,$3,$4,'hash-de-prueba',$5) RETURNING "id"`,
      [
        tenantId[row.tenant],
        row.role,
        `${key.toLowerCase()}@example.com`,
        `Usuario ${key}`,
        row.active,
      ],
    );
  }
  const sessions = await ensureSessions(migrator);

  // Geografia minima (idempotente: el contenedor se comparte entre pruebas).
  await q(
    `INSERT INTO "Country" ("code","name") VALUES ('AR','Argentina') ON CONFLICT ("code") DO NOTHING`,
  );
  const countryId = await one(`SELECT "id" FROM "Country" WHERE "code" = 'AR'`);
  await q(
    `INSERT INTO "Province" ("countryId","externalSource","externalId","slug","name")
     VALUES ($1,'georef','fx-30','fx-entre-rios','Entre Ríos') ON CONFLICT DO NOTHING`,
    [countryId],
  );
  const provinceId = await one(
    `SELECT "id" FROM "Province" WHERE "externalSource" = 'georef' AND "externalId" = 'fx-30'`,
  );
  await q(
    `INSERT INTO "Department" ("provinceId","externalSource","externalId","slug","name")
     VALUES ($1,'georef','fx-30113','fx-parana','Paraná') ON CONFLICT DO NOTHING`,
    [provinceId],
  );
  const departmentId = await one(
    `SELECT "id" FROM "Department" WHERE "externalSource" = 'georef' AND "externalId" = 'fx-30113'`,
  );
  const locality = async (externalId: string, slug: string, name: string): Promise<string> => {
    await q(
      `INSERT INTO "Locality" ("departmentId","externalSource","externalId","slug","name")
       VALUES ($1,'georef',$2,$3,$4) ON CONFLICT DO NOTHING`,
      [departmentId, externalId, slug, name],
    );
    return one(
      `SELECT "id" FROM "Locality" WHERE "externalSource" = 'georef' AND "externalId" = $1`,
      [externalId],
    );
  };
  const geo = {
    localityId: await locality("fx-30113010", "fx-oro-verde", "Oro Verde"),
    otherLocalityId: await locality("fx-30113020", "fx-colonia-avellaneda", "Colonia Avellaneda"),
  };

  const flat = async (table: string, slug: string, name: string): Promise<string> => {
    await q(
      `INSERT INTO "${table}" ("slug","name") VALUES ($1,$2) ON CONFLICT ("slug") DO NOTHING`,
      [slug, name],
    );
    return one(`SELECT "id" FROM "${table}" WHERE "slug" = $1`, [slug]);
  };
  const catalog = {
    propertyTypeId: seed.catalog.propertyTypeId,
    otherPropertyTypeId: await flat("PropertyType", "fx-departamento", "Departamento"),
    amenityId: seed.catalog.amenityId,
    otherAmenityId: await flat("Amenity", "fx-pileta", "Pileta"),
    roomTypeId: seed.catalog.roomTypeId,
    otherRoomTypeId: await flat("RoomType", "fx-cochera", "Cochera"),
  };

  const token = (user: UserKey): string => {
    const row = USER_ROW[user];
    const id = userId[user];
    const sid = sessions.get(id);
    if (!sid) throw new Error(`el usuario ${user} no tiene sesion viva`);
    return h.jwt.sign({ sub: id, sid, tid: tenantId[row.tenant], role: row.role });
  };
  const as = (user: UserKey) => ({ Authorization: `Bearer ${token(user)}` });

  const world: InventoryWorld = {
    h,
    tenantId,
    userId,
    geo,
    catalog,
    token,
    as,
    q,
    get: (user, url) => request(h.app).get(url).set(as(user)),
    post: (user, url, body = {}) => request(h.app).post(url).set(as(user)).send(body),
    put: (user, url, body = {}) => request(h.app).put(url).set(as(user)).send(body),
    del: (user, url) => request(h.app).delete(url).set(as(user)),
    propertyBody: (overrides = {}) => ({
      propertyTypeId: catalog.propertyTypeId,
      localityId: geo.localityId,
      address: "Av. Rivadavia 1234",
      geo: { lat: -31.74, lng: -60.52 },
      showExactLocation: false,
      coveredM2: 80,
      totalM2: 120,
      rooms: 4,
      bedrooms: 3,
      bathrooms: 2,
      ageYears: 10,
      condition: "good",
      amenityIds: [catalog.amenityId],
      roomDetails: [{ roomTypeId: catalog.roomTypeId, quantity: 3 }],
      ...overrides,
    }),
    listingBody: (propertyId, overrides = {}) => ({
      propertyId,
      operation: "sale",
      priceAmount: 14_500_000,
      priceCurrency: "USD",
      priceVisible: true,
      isFeatured: false,
      translations: [{ locale: "es", title: TITLE, description: DESCRIPTION }],
      ...overrides,
    }),
    async createProperty(user, overrides = {}) {
      const res = await world.post(user, "/api/v1/properties", world.propertyBody(overrides));
      if (res.status !== 201) throw new Error(`createProperty: ${String(res.status)} ${res.text}`);
      return (res.body as { data: { id: string } }).data.id;
    },
    async createListing(user, propertyId, overrides = {}) {
      const res = await world.post(
        user,
        "/api/v1/listings",
        world.listingBody(propertyId, overrides),
      );
      if (res.status !== 201) throw new Error(`createListing: ${String(res.status)} ${res.text}`);
      return (res.body as { data: { id: string } }).data.id;
    },
    async addImage(tenant, propertyId, options = {}) {
      const position = options.position ?? 0;
      return one(
        `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position","altByLocale")
         VALUES ($1,$2,'image',$3,$4,$5::jsonb) RETURNING "id"`,
        [
          tenantId[tenant],
          propertyId,
          `smartprop/${tenantId[tenant]}/properties/${propertyId}/foto_${String(position)}`,
          position,
          JSON.stringify(options.alt ?? { es: "Frente de la casa" }),
        ],
      );
    },
    async setLicense(tenant, license) {
      await q(`UPDATE "Tenant" SET "brokerLicense" = $1 WHERE "id" = $2`, [
        license,
        tenantId[tenant],
      ]);
    },
    async publishableListing(user, tenant = "a") {
      await world.setLicense(tenant, "CPI 1234");
      const propertyId = await world.createProperty(user);
      await world.addImage(tenant, propertyId);
      const listingId = await world.createListing(user, propertyId);
      return { propertyId, listingId };
    },
    async insertNeighborhood(input) {
      return one(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId")
         VALUES ($1,$2,$3,$4,$5) RETURNING "id"`,
        [
          input.localityId,
          input.slug,
          input.name,
          input.status,
          input.status === "pending_review" && input.tenant ? tenantId[input.tenant] : null,
        ],
      );
    },
  };
  return world;
}
