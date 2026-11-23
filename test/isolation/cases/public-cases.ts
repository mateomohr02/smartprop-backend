import { randomUUID } from "node:crypto";
import type { IsolationWorld, TenantKey } from "../../../test-utils/isolation-world.js";
import { diffSnapshots, snapshotTenant } from "../../../test-utils/isolation-world.js";
import type { PublicCase, RouteCase } from "../engine/cases.js";
import { call, scan, shape, tenantMarkers } from "../engine/routes-engine.js";

/**
 * RUTAS PUBLICAS DEL SITIO (M4-02): SEC-01/SEC-02/SEC-10/SEC-11 con las rutas REALES de `/api/v1/public/*`.
 * El motor prueba por cada una, con Postgres real y RLS: sin firma, firma de A declarando B, firma de B
 * declarando A, clave inventada y firma vencida (todos 401 sin datos); el control firmado por A devuelve datos
 * PROPIOS (no vacuo) y ninguno de B; B no cambia. Ademas, cada ruta prueba que con la firma de A se pide un
 * recurso que solo existe en B y se obtiene lo mismo que con un recurso inexistente (404).
 *
 * Datos: cada tenant recibe una publicacion con slug, titulo, localidad, barrio y direccion UNICOS (la
 * publicacion sembrada por defecto comparte slug entre A y B a proposito y no sirve para distinguirlos).
 */

const ISO = {
  slug: (key: TenantKey): string => `iso-${key}-casa`,
  title: (key: TenantKey): string => `Casa unica ${key.toUpperCase()} de aislamiento`,
  locality: (key: TenantKey): string => `Localidad ${key.toUpperCase()} Iso`,
  neighborhood: (key: TenantKey): string => `Barrio ${key.toUpperCase()} Iso`,
  amenity: (key: TenantKey): string => `Comodidad ${key.toUpperCase()} Iso`,
  address: (key: TenantKey): string => `Calle Secreta ${key.toUpperCase()} 1234`,
  portugueseSlug: "iso-a-casa-pt",
};

const ONE = async <T>(world: IsolationWorld, sql: string, params: unknown[] = []): Promise<T> => {
  const { rows } = await world.migrator.query<{ v: T }>(sql, params);
  return rows[0]!.v;
};

/** Publicacion unica por tenant, con geografia propia. Idempotente para los ids del mundo actual. */
export async function ensurePublicFixtures(world: IsolationWorld): Promise<void> {
  for (const key of ["a", "b"] as const) {
    const tenantId = world.seed[key].id;
    const exists = await world.migrator.query(
      `SELECT 1 FROM "ListingTranslation" WHERE "tenantId" = $1 AND "slug" = $2`,
      [tenantId, ISO.slug(key)],
    );
    if (exists.rowCount && exists.rowCount > 0) continue;
    const m = world.migrator;
    await m.query(
      `INSERT INTO "Country" ("code","name") VALUES ('AR','Argentina') ON CONFLICT ("code") DO NOTHING`,
    );
    const countryId = await ONE<string>(
      world,
      `SELECT "id" AS v FROM "Country" WHERE "code" = 'AR'`,
    );
    await m.query(
      `INSERT INTO "Province" ("countryId","externalSource","externalId","slug","name")
       VALUES ($1,'georef','iso-prov','iso-provincia','Provincia Iso') ON CONFLICT DO NOTHING`,
      [countryId],
    );
    const provinceId = await ONE<string>(
      world,
      `SELECT "id" AS v FROM "Province" WHERE "externalSource" = 'georef' AND "externalId" = 'iso-prov'`,
    );
    await m.query(
      `INSERT INTO "Department" ("provinceId","externalSource","externalId","slug","name")
       VALUES ($1,'georef','iso-dep','iso-depto','Depto Iso') ON CONFLICT DO NOTHING`,
      [provinceId],
    );
    const departmentId = await ONE<string>(
      world,
      `SELECT "id" AS v FROM "Department" WHERE "externalSource" = 'georef' AND "externalId" = 'iso-dep'`,
    );
    await m.query(
      `INSERT INTO "Locality" ("departmentId","externalSource","externalId","slug","name")
       VALUES ($1,'georef',$2,$3,$4) ON CONFLICT DO NOTHING`,
      [departmentId, `iso-loc-${key}`, `iso-loc-${key}`, ISO.locality(key)],
    );
    const localityId = await ONE<string>(
      world,
      `SELECT "id" AS v FROM "Locality" WHERE "externalSource" = 'georef' AND "externalId" = $1`,
      [`iso-loc-${key}`],
    );
    const neighborhoodSlug = `iso-barrio-${key}`;
    await m.query(
      `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus")
       VALUES ($1,$2,$3,'approved') ON CONFLICT DO NOTHING`,
      [localityId, neighborhoodSlug, ISO.neighborhood(key)],
    );
    const neighborhoodId = await ONE<string>(
      world,
      `SELECT "id" AS v FROM "Neighborhood" WHERE "localityId" = $1 AND "slug" = $2`,
      [localityId, neighborhoodSlug],
    );
    const propertyId = await ONE<string>(
      world,
      `INSERT INTO "Property" ("tenantId","propertyTypeId","localityId","neighborhoodId","address","lat","lng")
       VALUES ($1,$2,$3,$4,$5,-32.05,-60.35) RETURNING "id" AS v`,
      [tenantId, world.seed.catalog.propertyTypeId, localityId, neighborhoodId, ISO.address(key)],
    );
    // Comodidad propia de cada tenant (catalogo global): `GET /public/amenities` solo lista la del tenant de la firma.
    await m.query(`INSERT INTO "Amenity" ("slug","name") VALUES ($1,$2) ON CONFLICT DO NOTHING`, [
      `iso-comodidad-${key}`,
      ISO.amenity(key),
    ]);
    await m.query(
      `INSERT INTO "PropertyAmenity" ("tenantId","propertyId","amenityId")
       SELECT $1, $2, "id" FROM "Amenity" WHERE "slug" = $3`,
      [tenantId, propertyId, `iso-comodidad-${key}`],
    );
    const listingId = await ONE<string>(
      world,
      `INSERT INTO "Listing" ("tenantId","propertyId","operation","status","priceAmount","priceCurrency")
       VALUES ($1,$2,'sale','draft',9900000,'USD') RETURNING "id" AS v`,
      [tenantId, propertyId],
    );
    await m.query(
      `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title") VALUES ($1,$2,'es',$3,$4)`,
      [tenantId, listingId, ISO.slug(key), ISO.title(key)],
    );
    if (key === "a") {
      await m.query(
        `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title","status")
         VALUES ($1,$2,'pt',$3,'Casa unica A (pt)','approved')`,
        [tenantId, listingId, ISO.portugueseSlug],
      );
    }
    await m.query(
      `UPDATE "Listing" SET "status" = 'published', "publishedAt" = now() WHERE "id" = $1`,
      [listingId],
    );
  }
}

/** Datos de B que ninguna respuesta de A puede contener (ademas de los ids del mundo). */
const forbidden = (world: IsolationWorld): string[] => [
  ISO.slug("b"),
  ISO.title("b"),
  ISO.locality("b"),
  ISO.neighborhood("b"),
  ISO.amenity("b"),
  ISO.address("b"),
  ISO.address("a"),
  ...tenantMarkers(world, "b"),
];

const publicCase = (expectOwn: (world: IsolationWorld) => string[]): PublicCase => ({
  kind: "public",
  ownStatus: [200],
  prepare: ensurePublicFixtures,
  expectOwnMarkers: expectOwn,
  forbidMarkers: forbidden,
});

const PUBLIC = "/api/v1/public";

/**
 * `GET /public/listings/:locale/:slug`: un recurso ajeno se pide con un SLUG (no con un id) y `:locale` no es
 * un id de recurso, asi que el caso generico de ids propios/ajenos no aplica: se prueba aca completo.
 */
const detailCase: RouteCase = {
  kind: "custom",
  covers: ["SEC-01", "SEC-02", "FUN-05"],
  run: async (world, route) => {
    const out: string[] = [];
    const key = `${route.method.toUpperCase()} ${route.path}`;
    await ensurePublicFixtures(world);
    const app = world.app;
    const a = world.seed.a.id;
    const b = world.seed.b.id;
    const own = `${PUBLIC}/listings/es/${ISO.slug("a")}`;
    const foreign = `${PUBLIC}/listings/es/${ISO.slug("b")}`;
    const missing = `${PUBLIC}/listings/es/${randomUUID()}`;
    const sign = (
      url: string,
      declared: string,
      signWith: "a" | "b" | "none",
      extra: { timestamp?: number } = {},
    ) =>
      world.signedHeaders({ method: "GET", url, declaredTenantId: declared, signWith, ...extra });
    const before = await snapshotTenant(world.migrator, b);

    // SEC-02: sin firma, clave inventada, firma de A declarando B, firma de B declarando A, firma vencida.
    const now = Math.floor(world.clock.now().getTime() / 1000);
    const variants: Array<[string, Record<string, string>]> = [
      ["sin firma", {}],
      ["clave inventada", sign(own, a, "none")],
      ["firma de A declarando el tenant B (SEC-02)", sign(own, b, "a")],
      ["firma de B declarando el tenant A", sign(own, a, "b")],
      ["firma vencida", sign(own, a, "a", { timestamp: now - 3600 })],
    ];
    for (const [label, headers] of variants) {
      const reply = await call(app, "get", own, { headers });
      if (reply.status !== 401)
        out.push(`${key} · ${label}: respondio ${reply.status}, se esperaba 401`);
      scan(`${key} · ${label}`, reply.text, forbidden(world), out);
    }

    // Un slug que solo existe en B, con la firma valida de A: 404 igual a uno inexistente.
    const foreignReply = await call(app, "get", foreign, { headers: sign(foreign, a, "a") });
    const missingReply = await call(app, "get", missing, { headers: sign(missing, a, "a") });
    if (foreignReply.status !== 404) {
      out.push(
        `${key} · slug de B con firma de A: respondio ${foreignReply.status}, se esperaba 404`,
      );
    }
    if (shape(foreignReply) !== shape(missingReply)) {
      out.push(`${key} · el slug de B se distingue de uno inexistente`);
    }
    scan(`${key} · slug de B`, foreignReply.text, forbidden(world), out);

    // Control: A ve su publicacion (en es y en pt) y nada de B.
    const control = await call(app, "get", own, { headers: sign(own, a, "a") });
    if (control.status !== 200)
      out.push(`${key} · control de A: respondio ${control.status}, se esperaba 200`);
    if (!control.text.includes(ISO.title("a")))
      out.push(`${key} · el control de A no devolvio su publicacion`);
    scan(
      `${key} · control de A`,
      control.text,
      forbidden(world).filter((m) => m !== ISO.address("a")),
      out,
    );
    // La direccion exacta de A (ubicacion aproximada) tampoco sale.
    if (control.text.includes(ISO.address("a")))
      out.push(`${key} · el detalle de A filtro la direccion con ubicacion aproximada`);
    const pt = `${PUBLIC}/listings/pt/${ISO.portugueseSlug}`;
    const ptReply = await call(app, "get", pt, { headers: sign(pt, a, "a") });
    if (ptReply.status !== 200)
      out.push(`${key} · traduccion aprobada de A en pt: respondio ${ptReply.status}`);
    // Con la firma de B, el slug de A no existe.
    const crossed = await call(app, "get", own, { headers: sign(own, b, "b") });
    if (crossed.status !== 404)
      out.push(`${key} · slug de A con firma de B: respondio ${crossed.status}, se esperaba 404`);
    scan(
      `${key} · slug de A con firma de B`,
      crossed.text,
      [ISO.title("a"), ISO.address("a")],
      out,
    );

    const changed = diffSnapshots(before, await snapshotTenant(world.migrator, b));
    if (changed.length > 0) out.push(`${key}: el tenant B CAMBIO: ${changed.join(", ")}`);
    return out;
  },
};

export const PUBLIC_CASES: Record<string, RouteCase> = {
  "GET /api/v1/public/site": publicCase((world) => [world.seed.a.brandName, world.seed.a.domain]),
  "GET /api/v1/public/listings": publicCase((world) => [
    ISO.slug("a"),
    ISO.title("a"),
    ISO.locality("a"),
    world.seed.a.listingId,
  ]),
  "GET /api/v1/public/listings/map": publicCase((world) => [ISO.slug("a"), world.seed.a.listingId]),
  "GET /api/v1/public/listings/:locale/:slug": detailCase,
  "GET /api/v1/public/amenities": publicCase(() => [ISO.amenity("a")]),
  "GET /api/v1/public/locations": publicCase(() => [ISO.locality("a"), ISO.neighborhood("a")]),
  "GET /api/v1/public/sitemap": publicCase(() => [ISO.slug("a"), ISO.portugueseSlug]),
};
