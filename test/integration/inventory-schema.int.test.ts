import { MAX_AMOUNT } from "@smartprop/shared";
import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ListingModel,
  ListingStatusHistoryModel,
  ListingTranslationModel,
  PropertyAmenityModel,
  PropertyModel,
  initModels,
} from "../../src/db/models/index.js";
import { createMigrator } from "../../src/db/migrator.js";
import { TenantGuardError } from "../../src/db/tenant-guard.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import { connectSequelize, MIGRATIONS_AFTER_017 } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

/**
 * Migracion 015 · inventario (M3-02): CHECKs, triggers, unicos, FK compuestas, cascadas y privilegios,
 * contra un Postgres real. Cada prueba cubre una regla de `@smartprop/shared` o de L02 que la base tambien impone.
 */
describe("migracion 015 · inventario (Postgres real)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let app: Client;
  let sequelize: Sequelize;
  let appSequelize: Sequelize;
  let tenantA: string;
  let tenantB: string;
  let agentB: string;
  let propertyType: string;
  let amenity: string;
  let roomType: string;
  let locality: string;
  let counter = 0;

  const scalar = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
    (await migrator.query<{ v: T }>(sql, params)).rows[0]!.v;

  /** Sentencia con `migrator` (autocommit): devuelve el error de Postgres o `null`. */
  const failure = async (
    sql: string,
    params: unknown[] = [],
  ): Promise<{ code?: string; constraint?: string; message?: string } | null> => {
    try {
      await migrator.query(sql, params);
      return null;
    } catch (error) {
      return error as { code?: string; constraint?: string; message?: string };
    }
  };

  /** La sentencia debe fallar con `code` y, si se indica, con la restriccion `constraint`. */
  async function violates(
    sql: string,
    params: unknown[],
    code: string,
    constraint?: string,
  ): Promise<void> {
    const error = await failure(sql, params);
    expect(error, `se esperaba el error ${code} ${constraint ?? ""}`).not.toBeNull();
    expect(error?.code, error?.message).toBe(code);
    if (constraint) expect(error?.constraint, error?.message).toBe(constraint);
  }

  const id = async (sql: string, params: unknown[]): Promise<string> =>
    (await migrator.query<{ id: string }>(sql, params)).rows[0]!.id;

  async function newProperty(tenantId: string): Promise<string> {
    return id(
      `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,'Calle falsa 123') RETURNING "id"`,
      [tenantId, propertyType],
    );
  }

  /** Una publicacion nace como borrador (trigger de la 015) y llega al estado pedido por las transiciones de L02. */
  async function newListing(
    tenantId: string,
    propertyId: string,
    options: { operation?: string; status?: string; price?: number | null } = {},
  ): Promise<string> {
    const target = options.status ?? "draft";
    const price = options.price === undefined ? (target === "draft" ? null : 1000) : options.price;
    const listing = await id(
      `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceAmount","priceCurrency")
       VALUES ($1,$2,$3,$4,'USD') RETURNING "id"`,
      [tenantId, propertyId, options.operation ?? "sale", price],
    );
    const update = (set: string) =>
      migrator.query(`UPDATE "Listing" SET ${set} WHERE "id" = $1`, [listing]);
    if (target !== "draft") await update(`"status" = 'published', "publishedAt" = now()`);
    if (target === "paused") await update(`"status" = 'paused'`);
    if (target === "closed") {
      await update(`"status" = 'closed', "closedReason" = 'sold', "closedAt" = now()`);
    }
    return listing;
  }

  const newTenant = async (slug: string): Promise<string> =>
    id(
      `INSERT INTO "Tenant" ("slug","timezone") VALUES ($1,'America/Argentina/Cordoba') RETURNING "id"`,
      [slug],
    );

  const newUser = async (tenantId: string, email: string): Promise<string> =>
    id(
      `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
       VALUES ($1,'agent',$2,$2,'Agente','hash-de-prueba') RETURNING "id"`,
      [tenantId, email],
    );

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    sequelize = connectSequelize(pg.migratorUri);
    appSequelize = connectSequelize(pg.appUri);
    initModels(appSequelize);

    tenantA = await newTenant("inv-a");
    tenantB = await newTenant("inv-b");
    agentB = await newUser(tenantB, "agente-b@example.com");
    propertyType = await id(
      `INSERT INTO "PropertyType" ("slug","name") VALUES ('casa','Casa') RETURNING "id"`,
      [],
    );
    amenity = await id(
      `INSERT INTO "Amenity" ("slug","name") VALUES ('pileta','Pileta') RETURNING "id"`,
      [],
    );
    roomType = await id(
      `INSERT INTO "RoomType" ("slug","name") VALUES ('dormitorio','Dormitorio') RETURNING "id"`,
      [],
    );
    const country = await id(
      `INSERT INTO "Country" ("code","name") VALUES ('AR','Argentina') RETURNING "id"`,
      [],
    );
    const province = await id(
      `INSERT INTO "Province" ("countryId","externalSource","externalId","slug","name")
       VALUES ($1,'georef','30','entre-rios','Entre Rios') RETURNING "id"`,
      [country],
    );
    const department = await id(
      `INSERT INTO "Department" ("provinceId","externalSource","externalId","slug","name")
       VALUES ($1,'georef','30001','parana','Parana') RETURNING "id"`,
      [province],
    );
    locality = await id(
      `INSERT INTO "Locality" ("departmentId","externalSource","externalId","slug","name")
       VALUES ($1,'georef','3000100','crespo','Crespo') RETURNING "id"`,
      [department],
    );
  });

  afterAll(async () => {
    await app?.end();
    await migrator?.end();
    await appSequelize?.close();
    await sequelize?.close();
    await pg?.stop();
  });

  describe("migracion: sube y baja", () => {
    const TABLES = [
      "Listing",
      "ListingStatusHistory",
      "ListingTranslation",
      "Property",
      "PropertyAmenity",
      "PropertyMedia",
      "PropertyRoom",
    ];
    const present = async (): Promise<string[]> =>
      (
        await migrator.query<{ tablename: string }>(
          `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1) ORDER BY 1`,
          [TABLES],
        )
      ).rows.map((row) => row.tablename);

    it("la 015 es la ultima y deja las 7 tablas con RLS habilitado y forzado", async () => {
      expect(await present()).toEqual(TABLES);
      const { rows } = await migrator.query<{ relname: string; rls: boolean; force: boolean }>(
        `SELECT relname, relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
         WHERE relkind = 'r' AND relname = ANY($1) ORDER BY 1`,
        [TABLES],
      );
      expect(rows.map((row) => [row.relname, row.rls, row.force])).toEqual(
        TABLES.map((table) => [table, true, true]),
      );
    });

    it("down quita las tablas y el trigger; up los restaura (y el down no toca los catalogos)", async () => {
      const api = createMigrator(sequelize);
      // Con la base vacia de inventario: se prueba el ciclo completo.
      const reverted = await api.down({ step: 3 + MIGRATIONS_AFTER_017.length });
      expect(reverted.map((m) => m.name)).toEqual([
        ...[...MIGRATIONS_AFTER_017].reverse(),
        "017-tenant-site",
        "016-property-media-unique",
        "015-inventory",
      ]);
      expect(await present()).toEqual([]);
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM pg_proc WHERE proname = 'listing_enforce_transition'`,
        ),
      ).toBe(0);
      expect(await scalar<number>(`SELECT count(*)::int AS v FROM "PropertyType"`)).toBe(1);
      const applied = await api.up();
      expect(applied.map((m) => m.name)).toEqual([
        "015-inventory",
        "016-property-media-unique",
        "017-tenant-site",
        ...MIGRATIONS_AFTER_017,
      ]);
      expect(await present()).toEqual(TABLES);
    });

    it("toda tabla tiene tenantId NOT NULL con FK a Tenant y un indice compuesto que empieza por tenantId", async () => {
      for (const table of TABLES) {
        expect(
          await scalar<string>(
            `SELECT is_nullable AS v FROM information_schema.columns
             WHERE table_name = $1 AND column_name = 'tenantId'`,
            [table],
          ),
          table,
        ).toBe("NO");
        expect(
          await scalar<number>(
            `SELECT count(*)::int AS v FROM pg_constraint
             WHERE conrelid = format('%I', $1::text)::regclass AND contype = 'f'
               AND confrelid = '"Tenant"'::regclass`,
            [table],
          ),
          `${table} sin FK a Tenant`,
        ).toBe(1);
        expect(
          await scalar<number>(
            `SELECT count(*)::int AS v FROM pg_index x
             JOIN pg_class t ON t.oid = x.indrelid
             JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.indkey[0]
             WHERE t.relname = $1 AND a.attname = 'tenantId' AND x.indnatts > 1`,
            [table],
          ),
          `${table} sin indice compuesto por tenantId`,
        ).toBeGreaterThan(0);
      }
    });

    it("los indices del modelo existen: estado con INCLUDE de precio, GiST de geo, GIN trigram de direccion", async () => {
      const defs = Object.fromEntries(
        (
          await migrator.query<{ indexname: string; indexdef: string }>(
            `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`,
          )
        ).rows.map((row) => [row.indexname, row.indexdef]),
      );
      expect(defs.Listing_tenantId_status_idx).toMatch(
        /\("tenantId", status\) INCLUDE \("priceAmount", "priceCurrency"\)/,
      );
      expect(defs.Property_geo_gist_idx).toMatch(/USING gist \(geo\)/);
      expect(defs["Property_addressNorm_trgm_idx"]).toMatch(
        /USING gin \("addressNorm" gin_trgm_ops\)/,
      );
      expect(defs.ListingTranslation_tenant_locale_slug_key).toMatch(
        /UNIQUE INDEX .*("tenantId", locale, slug)/,
      );
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM pg_constraint
           WHERE conname = 'ListingTranslation_tenant_locale_slug_key' AND contype = 'u'`,
        ),
      ).toBe(1);
    });
  });

  describe("Property · CHECKs", () => {
    const insert = (columns: string, values: string, params: unknown[] = []) =>
      failure(
        `INSERT INTO "Property" ("tenantId","propertyTypeId","address",${columns})
         VALUES ('${tenantA}','${propertyType}','Calle 1',${values})`,
        params,
      );

    it("acepta un borrador minimo (solo tipo y direccion) y uno completo; el default de showExactLocation es false", async () => {
      const minimal = await newProperty(tenantA);
      expect(
        await scalar<boolean>(`SELECT "showExactLocation" AS v FROM "Property" WHERE "id" = $1`, [
          minimal,
        ]),
      ).toBe(false);
      expect(
        await insert(
          `"localityId","lat","lng","coveredM2","totalM2","rooms","bedrooms","bathrooms","condition","ageYears"`,
          `'${locality}',-32.03,-60.31,80,400,5,3,2,'good',0`,
        ),
      ).toBeNull();
    });

    it("direccion: 2 caracteres o mas de 200 se rechazan; 3 y 200 se aceptan", async () => {
      for (const address of ["ab", "  a ", "x".repeat(201)]) {
        await violates(
          `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,$3)`,
          [tenantA, propertyType, address],
          "23514",
          "Property_address_check",
        );
      }
      for (const address of ["abc", "x".repeat(200)]) {
        expect(
          await failure(
            `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,$3)`,
            [tenantA, propertyType, address],
          ),
        ).toBeNull();
      }
    });

    it("geo: lat y lng van de a pares y dentro de Argentina", async () => {
      expect((await insert(`"lat"`, `-32.03`))?.constraint).toBe("Property_geo_pair_check");
      expect((await insert(`"lng"`, `-60.31`))?.constraint).toBe("Property_geo_pair_check");
      for (const [lat, lng] of [
        [10, -60], // hemisferio norte
        [-23.55, -46.63], // Sao Paulo: fuera de la longitud
        [-55.2, -60], // al sur del limite
        [-32, -53.5], // al este del limite
      ]) {
        const error = await insert(`"lat","lng"`, `${lat},${lng}`);
        expect(error?.constraint, `${lat},${lng}`).toBe("Property_geo_bounds_check");
      }
      for (const [lat, lng] of [
        [-55.1, -73.6],
        [-21.7, -53.6],
      ]) {
        expect(await insert(`"lat","lng"`, `${lat},${lng}`), `${lat},${lng}`).toBeNull();
      }
    });

    it("geo: `geo` es el point generado (x = lng, y = lat) y nulo sin coordenadas", async () => {
      const withGeo = await id(
        `INSERT INTO "Property" ("tenantId","propertyTypeId","address","lat","lng") VALUES ($1,$2,'Calle geo 1',-32.03,-60.31) RETURNING "id"`,
        [tenantA, propertyType],
      );
      const { rows } = await migrator.query<{ x: number; y: number }>(
        `SELECT (geo)[0] AS x, (geo)[1] AS y FROM "Property" WHERE "id" = $1`,
        [withGeo],
      );
      expect(rows[0]).toEqual({ x: -60.31, y: -32.03 });
      const none = await newProperty(tenantA);
      expect(
        await scalar<string | null>(`SELECT geo::text AS v FROM "Property" WHERE "id" = $1`, [
          none,
        ]),
      ).toBeNull();
      // El rol que escribe nunca fija `geo`: es una columna generada.
      expect((await insert(`"geo"`, `point(1,1)`))?.code).toBe("428C9");
    });

    it("geo: la consulta de mapa por caja usa el indice GiST", async () => {
      await migrator.query(`BEGIN`);
      try {
        await migrator.query(`SET LOCAL enable_seqscan = off`);
        const { rows } = await migrator.query<{ "QUERY PLAN": string }>(
          `EXPLAIN SELECT "id" FROM "Property" WHERE "geo" <@ box '((-61,-33),(-60,-32))'`,
        );
        expect(rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("Property_geo_gist_idx");
        const hit = await migrator.query(
          `SELECT "id" FROM "Property" WHERE "geo" <@ box '((-61,-33),(-60,-32))'`,
        );
        expect(hit.rowCount).toBeGreaterThan(0);
      } finally {
        await migrator.query(`ROLLBACK`);
      }
    });

    it("barrio sin localidad se rechaza", async () => {
      const neighborhood = await id(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus") VALUES ($1,'centro','Centro','approved') RETURNING "id"`,
        [locality],
      );
      await violates(
        `INSERT INTO "Property" ("tenantId","propertyTypeId","address","neighborhoodId") VALUES ($1,$2,'Calle 1',$3)`,
        [tenantA, propertyType, neighborhood],
        "23514",
        // El trigger (BEFORE) corre antes que el CHECK: exige la localidad del barrio.
        "Property_neighborhood_visible_check",
      );
      expect(
        await failure(
          `INSERT INTO "Property" ("tenantId","propertyTypeId","address","localityId","neighborhoodId") VALUES ($1,$2,'Calle 1',$3,$4)`,
          [tenantA, propertyType, locality, neighborhood],
        ),
      ).toBeNull();
    });

    it("superficies: > 0, enteras y cubierta <= total (solo si ambas existen)", async () => {
      expect((await insert(`"coveredM2"`, `0`))?.constraint).toBe("Property_coveredM2_check");
      expect((await insert(`"totalM2"`, `-5`))?.constraint).toBe("Property_totalM2_check");
      expect((await insert(`"coveredM2","totalM2"`, `401,400`))?.constraint).toBe(
        "Property_covered_not_above_total_check",
      );
      expect(await insert(`"coveredM2","totalM2"`, `400,400`)).toBeNull();
      expect(await insert(`"coveredM2"`, `500`)).toBeNull(); // sin total no hay comparacion
      expect(await insert(`"totalM2"`, `30`)).toBeNull();
    });

    it("ambientes, dormitorios, banos (0..99) y antiguedad (0..300)", async () => {
      expect((await insert(`"rooms"`, `-1`))?.constraint).toBe("Property_rooms_check");
      expect((await insert(`"rooms"`, `100`))?.constraint).toBe("Property_rooms_check");
      expect((await insert(`"bedrooms"`, `-1`))?.constraint).toBe("Property_bedrooms_check");
      expect((await insert(`"bathrooms"`, `100`))?.constraint).toBe("Property_bathrooms_check");
      expect((await insert(`"ageYears"`, `301`))?.constraint).toBe("Property_ageYears_check");
      expect(await insert(`"rooms","bedrooms","bathrooms","ageYears"`, `0,0,99,300`)).toBeNull();
    });

    it("estado de conservacion: solo los del enum", async () => {
      expect((await insert(`"condition"`, `'ruina'`))?.constraint).toBe("Property_condition_check");
      for (const condition of ["new", "under_construction", "excellent", "good", "to_renovate"]) {
        expect(await insert(`"condition"`, `'${condition}'`), condition).toBeNull();
      }
    });

    it("la direccion normalizada (sin acentos) alimenta la busqueda tolerante a tipeo con el indice trigram", async () => {
      const prop = await id(
        `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,'Avenida Libertad 1450') RETURNING "id"`,
        [tenantA, propertyType],
      );
      expect(
        await scalar<string>(`SELECT "addressNorm" AS v FROM "Property" WHERE "id" = $1`, [prop]),
      ).toBe("avenida libertad 1450");
      await migrator.query(`BEGIN`);
      try {
        await migrator.query(`SET LOCAL enable_seqscan = off`);
        const plan = await migrator.query<{ "QUERY PLAN": string }>(
          `EXPLAIN SELECT "id" FROM "Property" WHERE "addressNorm" % 'avenida libertd 1450'`,
        );
        expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
          "Property_addressNorm_trgm_idx",
        );
        const hit = await migrator.query(
          `SELECT "id" FROM "Property" WHERE "addressNorm" % 'avenida libertd 1450'`,
        );
        expect(hit.rows.map((row) => row.id)).toContain(prop);
      } finally {
        await migrator.query(`ROLLBACK`);
      }
    });
  });

  describe("Listing · CHECKs y precio", () => {
    let property: string;
    const insert = (columns: string, values: string, propertyId = property) =>
      failure(
        `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceCurrency",${columns})
         VALUES ('${tenantA}','${propertyId}','temporary','ARS',${values})`,
      );

    beforeAll(async () => {
      property = await newProperty(tenantA);
    });

    it("un borrador no necesita precio; publicar si, aunque priceVisible sea false", async () => {
      const draft = await newListing(tenantA, property, { operation: "rent" });
      expect(
        await scalar<string | null>(`SELECT "priceAmount" AS v FROM "Listing" WHERE "id" = $1`, [
          draft,
        ]),
      ).toBeNull();
      await violates(
        `UPDATE "Listing" SET "status" = 'published' WHERE "id" = $1`,
        [draft],
        "23514",
        "Listing_price_required_check",
      );
      await violates(
        `UPDATE "Listing" SET "status" = 'published', "priceVisible" = false WHERE "id" = $1`,
        [draft],
        "23514",
        "Listing_price_required_check",
      );
      await migrator.query(
        `UPDATE "Listing" SET "status" = 'published', "priceAmount" = 500, "priceVisible" = false WHERE "id" = $1`,
        [draft],
      );
    });

    it("precio: > 0, entero y hasta MAX_AMOUNT; un monto mayor a int4 cabe (bigint)", async () => {
      expect((await insert(`"priceAmount"`, `0`))?.constraint).toBe("Listing_priceAmount_check");
      expect((await insert(`"priceAmount"`, `-1`))?.constraint).toBe("Listing_priceAmount_check");
      expect((await insert(`"priceAmount"`, `${MAX_AMOUNT + 1}`))?.constraint).toBe(
        "Listing_priceAmount_check",
      );
      const big = await newProperty(tenantA);
      expect(
        await failure(
          `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceCurrency","priceAmount")
           VALUES ($1,$2,'sale','ARS',${MAX_AMOUNT})`,
          [tenantA, big],
        ),
      ).toBeNull();
      expect(
        await scalar<boolean>(
          `SELECT "priceAmount" > 2147483647 AS v FROM "Listing" WHERE "propertyId" = $1`,
          [big],
        ),
      ).toBe(true);
    });

    it("expensas: >= 0 y hasta MAX_AMOUNT", async () => {
      expect((await insert(`"expensesAmountArs"`, `-1`))?.constraint).toBe(
        "Listing_expensesAmountArs_check",
      );
      expect((await insert(`"expensesAmountArs"`, `${MAX_AMOUNT + 1}`))?.constraint).toBe(
        "Listing_expensesAmountArs_check",
      );
      const p = await newProperty(tenantA);
      expect(await insert(`"expensesAmountArs"`, `0`, p)).toBeNull();
    });

    it("operacion, moneda y estado: solo los del enum; moneda obligatoria", async () => {
      const bad = (column: string, value: string) =>
        failure(
          `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceCurrency","status","priceAmount")
           VALUES ($1,$2,${column === "operation" ? `'${value}'` : "'sale'"},${column === "priceCurrency" ? `'${value}'` : "'USD'"},${column === "status" ? `'${value}'` : "'draft'"},10)`,
          [tenantA, property],
        );
      expect((await bad("operation", "swap"))?.constraint).toBe("Listing_operation_check");
      expect((await bad("priceCurrency", "GBP"))?.constraint).toBe("Listing_priceCurrency_check");
      // El trigger de INSERT (solo borrador) corre antes que el CHECK del enum.
      expect((await bad("status", "archived"))?.constraint).toBe("Listing_insert_draft_check");
      expect(
        (
          await failure(
            `INSERT INTO "Listing" ("tenantId","propertyId","operation") VALUES ($1,$2,'sale')`,
            [tenantA, property],
          )
        )?.code,
      ).toBe("23502");
    });

    it("closedReason: existe si y solo si esta cerrada; closedAt solo si esta cerrada", async () => {
      const toClosed = async (set: string) => {
        const l = await newListing(tenantA, await newProperty(tenantA), { status: "published" });
        return failure(`UPDATE "Listing" SET "status" = 'closed', ${set} WHERE "id" = $1`, [l]);
      };
      expect((await toClosed(`"closedAt" = now()`))?.constraint).toBe(
        "Listing_closed_reason_check",
      );
      expect((await toClosed(`"closedReason" = 'expired'`))?.constraint).toBe(
        "Listing_closedReason_check",
      );
      expect(await toClosed(`"closedReason" = 'sold', "closedAt" = now()`)).toBeNull();
      const q = await newListing(tenantA, await newProperty(tenantA), { price: 10 });
      await violates(
        `UPDATE "Listing" SET "status" = 'published', "closedReason" = 'sold' WHERE "id" = $1`,
        [q],
        "23514",
        "Listing_closed_reason_check",
      );
      await violates(
        `UPDATE "Listing" SET "status" = 'published', "closedAt" = now() WHERE "id" = $1`,
        [q],
        "23514",
        "Listing_closedAt_check",
      );
    });
  });

  describe("Listing · maquina de estados de L02 en la base (trigger)", () => {
    const status = (listingId: string) =>
      scalar<string>(`SELECT "status" AS v FROM "Listing" WHERE "id" = $1`, [listingId]);
    const move = (listingId: string, to: string, extra = "") =>
      failure(`UPDATE "Listing" SET "status" = '${to}' ${extra} WHERE "id" = $1`, [listingId]);

    it("ramas validas: draft -> published -> paused -> published -> closed (con motivo)", async () => {
      const p = await newProperty(tenantA);
      const listing = await newListing(tenantA, p, { price: 10 });
      expect(await status(listing)).toBe("draft");
      expect(await move(listing, "published")).toBeNull();
      expect(await move(listing, "paused")).toBeNull();
      expect(await move(listing, "published")).toBeNull();
      expect(
        await move(listing, "closed", `, "closedReason" = 'rented', "closedAt" = now()`),
      ).toBeNull();
      expect(await status(listing)).toBe("closed");
    });

    it("una cerrada no se reabre: ni a published, paused ni draft (Listing_closed_is_final_check)", async () => {
      const p = await newProperty(tenantA);
      const listing = await newListing(tenantA, p, { status: "closed" });
      for (const to of ["published", "paused", "draft"]) {
        const error = await move(listing, to, `, "closedReason" = NULL`);
        expect(error?.code, to).toBe("23514");
        expect(error?.constraint, to).toBe("Listing_closed_is_final_check");
      }
      expect(await status(listing)).toBe("closed");
    });

    it("el trigger corre antes que el CHECK: reabrir una cerrada falla con la regla de negocio aunque el CHECK tambien fallaria", async () => {
      const p = await newProperty(tenantA);
      const listing = await newListing(tenantA, p, { status: "closed" });
      const error = await move(listing, "published"); // deja closedReason: el CHECK tambien lo rechazaria
      expect(error?.constraint).toBe("Listing_closed_is_final_check");
    });

    it("una cerrada se congela: closedReason, closedAt, publishedAt, precio, destacada y agente no cambian; solo updatedAt", async () => {
      const p = await newProperty(tenantA);
      const listing = await newListing(tenantA, p, { status: "closed" });
      for (const set of [
        `"closedReason" = 'rented'`,
        `"closedAt" = now() + interval '1 day'`,
        `"closedAt" = NULL`,
        `"publishedAt" = now() + interval '1 day'`,
        `"priceAmount" = 5`,
        `"priceCurrency" = 'ARS'`,
        `"priceVisible" = false`,
        `"expensesAmountArs" = 7`,
        `"isFeatured" = true`,
        `"agentId" = '${agentB}'`,
      ]) {
        const error = await failure(`UPDATE "Listing" SET ${set} WHERE "id" = $1`, [listing]);
        expect(error?.constraint, set).toBe("Listing_closed_is_final_check");
      }
      expect(
        await failure(`UPDATE "Listing" SET "updatedAt" = now() WHERE "id" = $1`, [listing]),
      ).toBeNull();
    });

    it("una cerrada con agente: la baja del usuario anula agentId por la FK (el rechazo de reasignarlo lo cubre el test de congelamiento)", async () => {
      const own = await newUser(tenantA, "agente-cerrada@example.com");
      const draft = await newListing(tenantA, await newProperty(tenantA), { price: 10 });
      await migrator.query(`UPDATE "Listing" SET "agentId" = $2 WHERE "id" = $1`, [draft, own]);
      await migrator.query(`UPDATE "Listing" SET "status" = 'published' WHERE "id" = $1`, [draft]);
      await migrator.query(
        `UPDATE "Listing" SET "status" = 'closed', "closedReason" = 'sold' WHERE "id" = $1`,
        [draft],
      );
      await migrator.query(`DELETE FROM "User" WHERE "id" = $1`, [own]);
      expect(
        await scalar<string | null>(`SELECT "agentId" AS v FROM "Listing" WHERE "id" = $1`, [
          draft,
        ]),
      ).toBeNull();
    });

    it("propertyId y operation son inmutables tras el INSERT (en cualquier estado)", async () => {
      const p = await newProperty(tenantA);
      const other = await newProperty(tenantA);
      for (const status of ["draft", "published", "paused"]) {
        const listing = await newListing(tenantA, p, { operation: "rent", status });
        const moved = await failure(`UPDATE "Listing" SET "propertyId" = $2 WHERE "id" = $1`, [
          listing,
          other,
        ]);
        expect(moved?.constraint, status).toBe("Listing_immutable_columns_check");
        const changed = await failure(`UPDATE "Listing" SET "operation" = 'sale' WHERE "id" = $1`, [
          listing,
        ]);
        expect(changed?.constraint, status).toBe("Listing_immutable_columns_check");
        await migrator.query(`DELETE FROM "Listing" WHERE "id" = $1 AND "status" = 'draft'`, [
          listing,
        ]);
        if (status !== "draft") break; // una sola publicacion viva por (inmueble, operacion)
      }
    });

    it("el INSERT directo solo admite borrador: published, paused y closed se rechazan (duplicar e importar pasan por borrador)", async () => {
      const p = await newProperty(tenantA);
      for (const [status, extra] of [
        ["published", ""],
        ["paused", ""],
        ["closed", `,'sold'`],
      ]) {
        const error = await failure(
          `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceCurrency","priceAmount","status" ${extra ? ',"closedReason"' : ""})
           VALUES ($1,$2,'sale','USD',10,'${status}' ${extra})`,
          [tenantA, p],
        );
        expect(error?.constraint, status).toBe("Listing_insert_draft_check");
      }
    });

    it("solo se borra un borrador: DELETE de publicada, pausada o cerrada falla y el historial queda intacto", async () => {
      for (const status of ["published", "paused", "closed"]) {
        const listing = await newListing(tenantA, await newProperty(tenantA), { status });
        await migrator.query(
          `INSERT INTO "ListingStatusHistory" ("tenantId","listingId","toStatus") VALUES ($1,$2,'draft')`,
          [tenantA, listing],
        );
        const error = await failure(`DELETE FROM "Listing" WHERE "id" = $1`, [listing]);
        expect(error?.code, status).toBe("23514");
        expect(error?.constraint, status).toBe("Listing_delete_draft_only_check");
        expect(
          await scalar<number>(
            `SELECT count(*)::int AS v FROM "ListingStatusHistory" WHERE "listingId" = $1`,
            [listing],
          ),
          status,
        ).toBe(1);
        expect(
          await scalar<number>(`SELECT count(*)::int AS v FROM "Listing" WHERE "id" = $1`, [
            listing,
          ]),
        ).toBe(1);
      }
    });

    it("draft no se alcanza por UPDATE desde published ni paused (Listing_no_return_to_draft_check)", async () => {
      const p = await newProperty(tenantA);
      const listing = await newListing(tenantA, p, { price: 10 });
      await move(listing, "published");
      expect((await move(listing, "draft"))?.constraint).toBe("Listing_no_return_to_draft_check");
      await move(listing, "paused");
      expect((await move(listing, "draft"))?.constraint).toBe("Listing_no_return_to_draft_check");
    });

    it("un borrador solo sale publicando: draft -> paused y draft -> closed se rechazan", async () => {
      const p = await newProperty(tenantA);
      const listing = await newListing(tenantA, p, { price: 10 });
      expect((await move(listing, "paused"))?.constraint).toBe("Listing_transition_check");
      expect((await move(listing, "closed", `, "closedReason" = 'sold'`))?.constraint).toBe(
        "Listing_transition_check",
      );
      expect(await status(listing)).toBe("draft");
    });
  });

  describe("Listing · una publicacion viva por (inmueble, operacion)", () => {
    it("no admite dos no cerradas con la misma operacion; la cerrada no cuenta; otra operacion si", async () => {
      const p = await newProperty(tenantA);
      const first = await newListing(tenantA, p, { operation: "sale" });
      await violates(
        `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceCurrency") VALUES ($1,$2,'sale','USD')`,
        [tenantA, p],
        "23505",
        "Listing_open_property_operation_key",
      );
      expect(await newListing(tenantA, p, { operation: "rent" })).toBeTruthy();
      await migrator.query(
        `UPDATE "Listing" SET "status" = 'published', "priceAmount" = 5 WHERE "id" = $1`,
        [first],
      );
      await migrator.query(
        `UPDATE "Listing" SET "status" = 'closed', "closedReason" = 'sold' WHERE "id" = $1`,
        [first],
      );
      // D15.2: el inmueble vuelve al mercado con una publicacion NUEVA.
      expect(await newListing(tenantA, p, { operation: "sale" })).toBeTruthy();
    });
  });

  describe("ListingTranslation", () => {
    let listing: string;
    let other: string;
    const insert = (
      listingId: string,
      tenantId: string,
      locale: string,
      slug: string,
      extra = "",
    ) =>
      failure(
        `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title"${extra ? ",description" : ""})
         VALUES ($1,$2,$3,$4,'Casa con pileta'${extra ? ",$5" : ""})`,
        extra ? [tenantId, listingId, locale, slug, extra] : [tenantId, listingId, locale, slug],
      );

    beforeAll(async () => {
      listing = await newListing(tenantA, await newProperty(tenantA));
      other = await newListing(tenantA, await newProperty(tenantA));
    });

    it("idioma, estado y slug validos; titulo no vacio; descripcion de hasta 5000", async () => {
      expect((await insert(listing, tenantA, "fr", "casa"))?.constraint).toBe(
        "ListingTranslation_locale_check",
      );
      for (const slug of [
        "Casa",
        "casa nueva",
        "-casa",
        "casa-",
        "casa--dos",
        "",
        "a".repeat(121),
      ]) {
        expect((await insert(listing, tenantA, "es", slug))?.constraint, slug).toBe(
          "ListingTranslation_slug_check",
        );
      }
      expect(
        (
          await failure(
            `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title") VALUES ($1,$2,'es','x-1','   ')`,
            [tenantA, listing],
          )
        )?.constraint,
      ).toBe("ListingTranslation_title_check");
      expect(
        (
          await failure(
            `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title","status") VALUES ($1,$2,'es','x-2','Titulo','auto')`,
            [tenantA, listing],
          )
        )?.constraint,
      ).toBe("ListingTranslation_status_check");
      expect((await insert(listing, tenantA, "es", "x-3", "d".repeat(5001)))?.constraint).toBe(
        "ListingTranslation_description_check",
      );
      expect(await insert(listing, tenantA, "es", "a".repeat(120), "d".repeat(5000))).toBeNull();
    });

    it("el slug es unico por tenant + idioma: mismo slug en otro idioma o en otro tenant esta permitido", async () => {
      expect(await insert(other, tenantA, "es", "casa-unica")).toBeNull();
      const clash = await insert(listing, tenantA, "es", "casa-unica");
      expect(clash?.code).toBe("23505");
      expect(clash?.constraint).toBe("ListingTranslation_tenant_locale_slug_key");
      expect(await insert(other, tenantA, "pt", "casa-unica")).toBeNull();
      const listingB = await newListing(tenantB, await newProperty(tenantB));
      expect(await insert(listingB, tenantB, "es", "casa-unica")).toBeNull();
    });

    it("una sola traduccion por (publicacion, idioma)", async () => {
      const p = await newListing(tenantA, await newProperty(tenantA));
      expect(await insert(p, tenantA, "en", "house-one")).toBeNull();
      const clash = await insert(p, tenantA, "en", "house-two");
      expect(clash?.constraint).toBe("ListingTranslation_listing_locale_key");
    });
  });

  describe("PropertyMedia, PropertyRoom, PropertyAmenity", () => {
    let property: string;
    const media = (propertyId: string, position: number, extra: Record<string, string> = {}) =>
      failure(
        `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position","altByLocale")
         VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
        [
          tenantA,
          propertyId,
          extra.type ?? "image",
          extra.cloudinaryId ?? `smartprop/${tenantA}/properties/${propertyId}/foto_${position}`,
          position,
          extra.alt ?? "{}",
        ],
      );

    beforeAll(async () => {
      property = await newProperty(tenantA);
    });

    it("tipo de medio, identificador de Cloudinary y posicion validos", async () => {
      expect((await media(property, 0, { type: "audio" }))?.constraint).toBe(
        "PropertyMedia_type_check",
      );
      const folder = `smartprop/${tenantA}/properties/${property}`;
      for (const cloudinaryId of [
        "sin-carpeta",
        `${folder}/con espacio`,
        `/${folder}/a`,
        `${folder}/${"a".repeat(260)}`,
      ]) {
        expect((await media(property, 0, { cloudinaryId }))?.constraint, cloudinaryId).toMatch(
          /^PropertyMedia_cloudinaryId_(folder_)?check$/,
        );
      }
      expect((await media(property, -1))?.constraint).toBe("PropertyMedia_position_check");
      for (const type of ["image", "video", "floorplan", "tour"]) {
        const p = await newProperty(tenantA);
        expect(await media(p, 0, { type }), type).toBeNull();
      }
    });

    it("altByLocale: objeto con claves de idioma conocidas", async () => {
      const p = await newProperty(tenantA);
      for (const alt of ["[]", '"texto"', "null", '{"fr":"Frente"}']) {
        expect((await media(p, 0, { alt }))?.constraint, alt).toBe(
          "PropertyMedia_altByLocale_check",
        );
      }
      expect(await media(p, 0, { alt: '{"es":"Frente","en":"Front","pt":"Frente"}' })).toBeNull();
    });

    it("altByLocale: cada valor es texto de 1 a 200 caracteres", async () => {
      const p = await newProperty(tenantA);
      for (const alt of [
        '{"es":1}',
        '{"es":null}',
        '{"es":["x"]}',
        '{"es":{"a":"b"}}',
        '{"es":""}',
        '{"es":"   "}',
        `{"es":"${"a".repeat(201)}"}`,
        // El tope se mide sobre el largo bruto: el relleno de espacios o saltos no lo evade.
        JSON.stringify({ es: " ".repeat(10_000) + "a" }),
        JSON.stringify({ es: "a" + "\n".repeat(10_000) }),
      ]) {
        expect((await media(p, 0, { alt }))?.constraint, alt).toBe(
          "PropertyMedia_altByLocale_check",
        );
      }
      expect(await media(p, 0, { alt: `{"es":"${"a".repeat(200)}"}` })).toBeNull();
    });

    it("la carpeta del medio es la del tenant y del inmueble: B no registra la carpeta de A ni la de otra propiedad propia (23514)", async () => {
      const propertyA = await newProperty(tenantA);
      const propertyB = await newProperty(tenantB);
      const otherB = await newProperty(tenantB);
      const insertB = (propertyId: string, cloudinaryId: string) =>
        failure(
          `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position") VALUES ($1,$2,'image',$3,0)`,
          [tenantB, propertyId, cloudinaryId],
        );
      const own = `smartprop/${tenantB}/properties/${propertyB}`;
      for (const cloudinaryId of [
        `smartprop/${tenantA}/properties/${propertyA}/robada`, // carpeta de A
        `smartprop/${tenantA}/properties/${propertyB}/robada`, // tenant de A, inmueble propio
        `smartprop/${tenantB}/properties/${otherB}/otra`, // otra propiedad del mismo tenant
        `tenants/${tenantB}/properties/${propertyB}/vieja`, // raiz distinta
        `smartprop/${tenantB}/${propertyB}/sin-properties`,
        `${own}/../${propertyA}/x`,
        `${own}//x`,
        `${own}/./x`, // segmento solo de puntos
        `${own}/.`,
        `${own}/.../x`,
        `${own}/x\u0001y`,
        `${own}`,
        `${own}/`,
      ]) {
        const error = await insertB(propertyB, cloudinaryId);
        expect(error?.code, cloudinaryId).toBe("23514");
      }
      expect(
        (await insertB(propertyB, `smartprop/${tenantA}/properties/${propertyA}/x`))?.constraint,
      ).toBe("PropertyMedia_cloudinaryId_folder_check");
      expect(await insertB(propertyB, `${own}/foto_1.jpg`)).toBeNull();
    });

    it("la posicion es unica por inmueble y se puede reordenar (intercambio en un UPDATE, o diferido en varias sentencias)", async () => {
      const p = await newProperty(tenantA);
      expect(await media(p, 0)).toBeNull();
      expect(await media(p, 1)).toBeNull();
      expect(
        (await media(p, 1, { cloudinaryId: `smartprop/${tenantA}/properties/${p}/otra` }))
          ?.constraint,
      ).toBe("PropertyMedia_property_position_key");
      // Mismo numero en OTRO inmueble: permitido.
      expect(await media(await newProperty(tenantA), 0)).toBeNull();

      // Un solo UPDATE que intercambia posiciones: la restriccion se verifica al terminar la sentencia.
      await migrator.query(
        `UPDATE "PropertyMedia" SET "position" = 1 - "position" WHERE "propertyId" = $1`,
        [p],
      );
      expect(
        (
          await migrator.query(
            `SELECT "position" FROM "PropertyMedia" WHERE "propertyId" = $1 ORDER BY "cloudinaryId"`,
            [p],
          )
        ).rows.map((row) => row.position),
      ).toEqual([1, 0]);

      // Varias sentencias: sin diferir, la primera falla (foto_0 pasa a la posicion 0, ocupada por foto_1)...
      const moveFirst = `UPDATE "PropertyMedia" SET "position" = 0 WHERE "propertyId" = $1 AND "cloudinaryId" LIKE '%foto_0'`;
      const moveSecond = `UPDATE "PropertyMedia" SET "position" = 1 WHERE "propertyId" = $1 AND "cloudinaryId" LIKE '%foto_1'`;
      await migrator.query(`BEGIN`);
      try {
        expect((await failure(moveFirst, [p]))?.constraint).toBe(
          "PropertyMedia_property_position_key",
        );
      } finally {
        await migrator.query(`ROLLBACK`);
      }
      // ...y con SET CONSTRAINTS ... DEFERRED el orden final valido se verifica recien al COMMIT.
      await migrator.query(`BEGIN`);
      await migrator.query(`SET CONSTRAINTS "PropertyMedia_property_position_key" DEFERRED`);
      await migrator.query(moveFirst, [p]);
      await migrator.query(moveSecond, [p]);
      await migrator.query(`COMMIT`);
      expect(
        (
          await migrator.query(
            `SELECT "position" FROM "PropertyMedia" WHERE "propertyId" = $1 ORDER BY "cloudinaryId"`,
            [p],
          )
        ).rows.map((row) => row.position),
      ).toEqual([0, 1]);

      // Diferida con un duplicado que no se resuelve: el error aparece al COMMIT.
      await migrator.query(`BEGIN`);
      await migrator.query(`SET CONSTRAINTS "PropertyMedia_property_position_key" DEFERRED`);
      await migrator.query(`UPDATE "PropertyMedia" SET "position" = 5 WHERE "propertyId" = $1`, [
        p,
      ]);
      const commit = await failure(`COMMIT`);
      expect(commit?.code).toBe("23505");
      expect(commit?.constraint).toBe("PropertyMedia_property_position_key");
    });

    it("ambientes: cantidad >= 1 y un tipo por inmueble", async () => {
      const p = await newProperty(tenantA);
      const room = (quantity: number) =>
        failure(
          `INSERT INTO "PropertyRoom" ("tenantId","propertyId","roomTypeId","quantity") VALUES ($1,$2,$3,$4)`,
          [tenantA, p, roomType, quantity],
        );
      expect((await room(0))?.constraint).toBe("PropertyRoom_quantity_check");
      expect(await room(3)).toBeNull();
      expect((await room(1))?.constraint).toBe("PropertyRoom_property_roomType_key");
    });

    it("comodidades: PK compuesta (inmueble, comodidad)", async () => {
      const p = await newProperty(tenantA);
      const add = () =>
        failure(
          `INSERT INTO "PropertyAmenity" ("tenantId","propertyId","amenityId") VALUES ($1,$2,$3)`,
          [tenantA, p, amenity],
        );
      expect(await add()).toBeNull();
      expect((await add())?.constraint).toBe("PropertyAmenity_pkey");
    });
  });

  describe("FK compuestas: un hijo nunca apunta a un padre de otro tenant (23503)", () => {
    let propertyA: string;
    let listingA: string;

    beforeAll(async () => {
      propertyA = await newProperty(tenantA);
      listingA = await newListing(tenantA, propertyA);
    });

    it("una Listing de B no puede apuntar a una Property de A", async () => {
      await violates(
        `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceCurrency") VALUES ($1,$2,'rent','USD')`,
        [tenantB, propertyA],
        "23503",
        "Listing_property_fkey",
      );
    });

    it("medios, ambientes y comodidades de B no pueden colgar de una Property de A", async () => {
      await violates(
        `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position") VALUES ($1,$2,'image',$3,0)`,
        [tenantB, propertyA, `smartprop/${tenantB}/properties/${propertyA}/x`],
        "23503",
        "PropertyMedia_property_fkey",
      );
      await violates(
        `INSERT INTO "PropertyRoom" ("tenantId","propertyId","roomTypeId","quantity") VALUES ($1,$2,$3,1)`,
        [tenantB, propertyA, roomType],
        "23503",
        "PropertyRoom_property_fkey",
      );
      await violates(
        `INSERT INTO "PropertyAmenity" ("tenantId","propertyId","amenityId") VALUES ($1,$2,$3)`,
        [tenantB, propertyA, amenity],
        "23503",
        "PropertyAmenity_property_fkey",
      );
    });

    it("traducciones e historial de B no pueden colgar de una Listing de A", async () => {
      await violates(
        `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title") VALUES ($1,$2,'es','cruzada','Titulo')`,
        [tenantB, listingA],
        "23503",
        "ListingTranslation_listing_fkey",
      );
      await violates(
        `INSERT INTO "ListingStatusHistory" ("tenantId","listingId","toStatus") VALUES ($1,$2,'draft')`,
        [tenantB, listingA],
        "23503",
        "ListingStatusHistory_listing_fkey",
      );
    });

    it("el agente debe ser de la misma inmobiliaria; si el usuario se elimina, solo se anula agentId", async () => {
      await violates(
        `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceCurrency","agentId") VALUES ($1,$2,'rent','USD',$3)`,
        [tenantA, propertyA, agentB],
        "23503",
        "Listing_agent_fkey",
      );
      const own = await newUser(tenantA, "agente-a2@example.com");
      const p = await newProperty(tenantA);
      const listing = await id(
        `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceCurrency","agentId") VALUES ($1,$2,'sale','USD',$3) RETURNING "id"`,
        [tenantA, p, own],
      );
      await migrator.query(`DELETE FROM "User" WHERE "id" = $1`, [own]);
      const { rows } = await migrator.query<{ agentId: string | null; tenantId: string }>(
        `SELECT "agentId","tenantId" FROM "Listing" WHERE "id" = $1`,
        [listing],
      );
      expect(rows[0]).toEqual({ agentId: null, tenantId: tenantA });
    });

    it("el tenantId debe existir (FK a Tenant)", async () => {
      await violates(
        `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES (gen_random_uuid(),$1,'Calle 1')`,
        [propertyType],
        "23503",
        "Property_tenantId_fkey",
      );
    });
  });

  describe("borrado: RESTRICT hacia las publicaciones y CASCADE hacia los hijos propios", () => {
    it("un inmueble con publicaciones no se borra (RESTRICT), ni siquiera si la publicacion es un borrador", async () => {
      const p = await newProperty(tenantA);
      await newListing(tenantA, p);
      const error = await failure(`DELETE FROM "Property" WHERE "id" = $1`, [p]);
      // RESTRICT (a diferencia de NO ACTION) falla en el acto; ambos informan 23503.
      expect(error?.code).toBe("23503");
      expect(error?.constraint).toBe("Listing_property_fkey");
      expect(
        await scalar<number>(`SELECT count(*)::int AS v FROM "Property" WHERE "id" = $1`, [p]),
      ).toBe(1);
    });

    it("un inmueble sin publicaciones se borra con sus medios, ambientes y comodidades", async () => {
      const p = await newProperty(tenantA);
      await migrator.query(
        `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position") VALUES ($1,$2,'image',$3,0)`,
        [tenantA, p, `smartprop/${tenantA}/properties/${p}/borrar`],
      );
      await migrator.query(
        `INSERT INTO "PropertyRoom" ("tenantId","propertyId","roomTypeId","quantity") VALUES ($1,$2,$3,2)`,
        [tenantA, p, roomType],
      );
      await migrator.query(
        `INSERT INTO "PropertyAmenity" ("tenantId","propertyId","amenityId") VALUES ($1,$2,$3)`,
        [tenantA, p, amenity],
      );
      await migrator.query(`DELETE FROM "Property" WHERE "id" = $1`, [p]);
      for (const table of ["PropertyMedia", "PropertyRoom", "PropertyAmenity"]) {
        expect(
          await scalar<number>(
            `SELECT count(*)::int AS v FROM "${table}" WHERE "propertyId" = $1`,
            [p],
          ),
          table,
        ).toBe(0);
      }
    });

    it("borrar un borrador arrastra sus traducciones y su historial", async () => {
      const p = await newProperty(tenantA);
      const listing = await newListing(tenantA, p);
      await migrator.query(
        `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title") VALUES ($1,$2,'es','borrador-borrable','Titulo')`,
        [tenantA, listing],
      );
      await migrator.query(
        `INSERT INTO "ListingStatusHistory" ("tenantId","listingId","toStatus") VALUES ($1,$2,'draft')`,
        [tenantA, listing],
      );
      await migrator.query(`DELETE FROM "Listing" WHERE "id" = $1`, [listing]);
      for (const table of ["ListingTranslation", "ListingStatusHistory"]) {
        expect(
          await scalar<number>(`SELECT count(*)::int AS v FROM "${table}" WHERE "listingId" = $1`, [
            listing,
          ]),
          table,
        ).toBe(0);
      }
    });

    it("los catalogos referenciados no se borran (RESTRICT): tipo, ambiente, comodidad, localidad", async () => {
      const p = await newProperty(tenantA);
      await migrator.query(
        `INSERT INTO "PropertyRoom" ("tenantId","propertyId","roomTypeId","quantity") VALUES ($1,$2,$3,1)`,
        [tenantA, p, roomType],
      );
      await migrator.query(
        `INSERT INTO "PropertyAmenity" ("tenantId","propertyId","amenityId") VALUES ($1,$2,$3)`,
        [tenantA, p, amenity],
      );
      await migrator.query(`UPDATE "Property" SET "localityId" = $2 WHERE "id" = $1`, [
        p,
        locality,
      ]);
      for (const [table, rowId] of [
        ["PropertyType", propertyType],
        ["RoomType", roomType],
        ["Amenity", amenity],
        ["Locality", locality],
      ]) {
        const error = await failure(`DELETE FROM "${table}" WHERE "id" = $1`, [rowId]);
        expect(error?.code, table).toBe("23503");
      }
    });
  });

  describe("ListingStatusHistory · append-only", () => {
    let listing: string;
    let row: string;

    beforeAll(async () => {
      listing = await newListing(tenantA, await newProperty(tenantA));
      row = await id(
        `INSERT INTO "ListingStatusHistory" ("tenantId","listingId","fromStatus","toStatus") VALUES ($1,$2,NULL,'draft') RETURNING "id"`,
        [tenantA, listing],
      );
    });

    it("CHECKs: estados del enum, motivo solo al cerrar y sin transicion nula", async () => {
      const ins = (from: string | null, to: string, reason: string | null) =>
        failure(
          `INSERT INTO "ListingStatusHistory" ("tenantId","listingId","fromStatus","toStatus","closedReason") VALUES ($1,$2,$3,$4,$5)`,
          [tenantA, listing, from, to, reason],
        );
      expect((await ins("draft", "deleted", null))?.constraint).toBe(
        "ListingStatusHistory_toStatus_check",
      );
      expect((await ins("abierta", "paused", null))?.constraint).toBe(
        "ListingStatusHistory_fromStatus_check",
      );
      expect((await ins("published", "closed", null))?.constraint).toBe(
        "ListingStatusHistory_closed_reason_check",
      );
      expect((await ins("draft", "published", "sold"))?.constraint).toBe(
        "ListingStatusHistory_closed_reason_check",
      );
      expect((await ins("paused", "paused", null))?.constraint).toBe(
        "ListingStatusHistory_changed_check",
      );
      expect(await ins("published", "closed", "sold")).toBeNull();
    });

    it("userId no es FK: acepta un id que ya no existe (sobrevive a la baja del usuario)", async () => {
      expect(
        await failure(
          `INSERT INTO "ListingStatusHistory" ("tenantId","listingId","toStatus","userId") VALUES ($1,$2,'published',gen_random_uuid())`,
          [tenantA, listing],
        ),
      ).toBeNull();
    });

    it("el rol app inserta y lee en su tenant, pero no puede UPDATE, DELETE ni TRUNCATE (42501)", async () => {
      await inContext(app, { tenantId: tenantA }, async (c) => {
        const inserted = await c.query(
          `INSERT INTO "ListingStatusHistory" ("tenantId","listingId","fromStatus","toStatus") VALUES ($1,$2,'draft','published')`,
          [tenantA, listing],
        );
        expect(inserted.rowCount).toBe(1);
      });
      await inContext(app, { tenantId: tenantA }, async (c) => {
        expect(
          (await c.query(`SELECT 1 FROM "ListingStatusHistory" WHERE "id" = $1`, [row])).rowCount,
        ).toBe(1);
      });
      await inContext(app, { tenantId: tenantA }, (c) =>
        expectSqlState(
          c.query(`UPDATE "ListingStatusHistory" SET "toStatus" = 'closed' WHERE "id" = $1`, [row]),
          "42501",
        ),
      );
      await inContext(app, { tenantId: tenantA }, (c) =>
        expectSqlState(
          c.query(`DELETE FROM "ListingStatusHistory" WHERE "id" = $1`, [row]),
          "42501",
        ),
      );
      await inContext(app, { tenantId: tenantA }, (c) =>
        expectSqlState(c.query(`TRUNCATE "ListingStatusHistory"`), "42501"),
      );
    });

    it("PropertyAmenity: el rol app no tiene UPDATE (la lista se reemplaza borrando e insertando)", async () => {
      const p = await newProperty(tenantA);
      await migrator.query(
        `INSERT INTO "PropertyAmenity" ("tenantId","propertyId","amenityId") VALUES ($1,$2,$3)`,
        [tenantA, p, amenity],
      );
      await inContext(app, { tenantId: tenantA }, (c) =>
        expectSqlState(
          c.query(`UPDATE "PropertyAmenity" SET "updatedAt" = now() WHERE "propertyId" = $1`, [p]),
          "42501",
        ),
      );
      await inContext(app, { tenantId: tenantA }, async (c) => {
        expect(
          (await c.query(`DELETE FROM "PropertyAmenity" WHERE "propertyId" = $1`, [p])).rowCount,
        ).toBe(1);
      });
    });
  });

  describe("property neighborhood FK · el trigger exige un barrio visible bajo RLS y de la localidad (cierra el oraculo de la FK)", () => {
    let pendingOfA: string;
    let approved: string;
    let otherLocality: string;
    let approvedOtherLocality: string;
    const GENERIC = /el barrio no es valido para esa localidad/;

    const insertProperty = (
      c: Client,
      tenantId: string,
      loc: string | null,
      neighborhood: string,
    ) =>
      c.query(
        `INSERT INTO "Property" ("tenantId","propertyTypeId","address","localityId","neighborhoodId") VALUES ($1,$2,'Calle 9',$3,$4)`,
        [tenantId, propertyType, loc, neighborhood],
      );

    /** Error de la sentencia (por SQLSTATE y mensaje) o null; siempre dentro de un contexto que termina en ROLLBACK. */
    const attempt = (tenantId: string, loc: string | null, neighborhood: string) =>
      inContext(app, { tenantId }, async (c) => {
        try {
          await insertProperty(c, tenantId, loc, neighborhood);
          return null;
        } catch (error) {
          return error as { code?: string; message: string; constraint?: string };
        }
      });

    beforeAll(async () => {
      pendingOfA = await id(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId")
         VALUES ($1,'barrio-secreto-de-a','Barrio secreto de A','pending_review',$2) RETURNING "id"`,
        [locality, tenantA],
      );
      approved = await id(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus") VALUES ($1,'aprobado-comun','Aprobado comun','approved') RETURNING "id"`,
        [locality],
      );
      const department = await scalar<string>(
        `SELECT "departmentId" AS v FROM "Locality" WHERE "id" = $1`,
        [locality],
      );
      otherLocality = await id(
        `INSERT INTO "Locality" ("departmentId","externalSource","externalId","slug","name")
         VALUES ($1,'georef','3000200','otra-localidad','Otra localidad') RETURNING "id"`,
        [department],
      );
      approvedOtherLocality = await id(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus") VALUES ($1,'aprobado-lejano','Aprobado lejano','approved') RETURNING "id"`,
        [otherLocality],
      );
    });

    it("B no ve el barrio pendiente de A bajo RLS (0 filas), A si", async () => {
      await inContext(app, { tenantId: tenantB }, async (c) => {
        expect(
          (await c.query(`SELECT 1 FROM "Neighborhood" WHERE "id" = $1`, [pendingOfA])).rowCount,
        ).toBe(0);
      });
      await inContext(app, { tenantId: tenantA }, async (c) => {
        expect(
          (await c.query(`SELECT 1 FROM "Neighborhood" WHERE "id" = $1`, [pendingOfA])).rowCount,
        ).toBe(1);
      });
    });

    it("B no puede referenciar el pendiente de A ni un uuid inexistente ni un barrio de otra localidad: error identico", async () => {
      const errors = [
        await attempt(tenantB, locality, pendingOfA),
        await attempt(tenantB, locality, "00000000-0000-4000-8000-000000000000"),
        await attempt(tenantB, locality, approvedOtherLocality),
        await attempt(tenantB, null, approved),
      ];
      for (const error of errors) {
        expect(error?.code).toBe("23514");
        expect(error?.constraint).toBe("Property_neighborhood_visible_check");
        expect(error?.message).toMatch(GENERIC);
      }
      // Mismo codigo, restriccion y mensaje: no hay oraculo de existencia.
      expect(new Set(errors.map((e) => `${e?.code}|${e?.constraint}|${e?.message}`)).size).toBe(1);
    });

    it("el creador y cualquier tenant con un barrio aprobado de la misma localidad si pueden", async () => {
      expect(await attempt(tenantA, locality, pendingOfA)).toBeNull();
      expect(await attempt(tenantA, locality, approved)).toBeNull();
      expect(await attempt(tenantB, locality, approved)).toBeNull();
    });

    it("tambien al actualizar: cambiar el barrio o la localidad de un inmueble existente revalida", async () => {
      const own = await id(
        `INSERT INTO "Property" ("tenantId","propertyTypeId","address","localityId","neighborhoodId") VALUES ($1,$2,'Calle 10',$3,$4) RETURNING "id"`,
        [tenantB, propertyType, locality, approved],
      );
      await inContext(app, { tenantId: tenantB }, async (c) => {
        await expect(
          c.query(`UPDATE "Property" SET "neighborhoodId" = $2 WHERE "id" = $1`, [own, pendingOfA]),
        ).rejects.toMatchObject({
          code: "23514",
          constraint: "Property_neighborhood_visible_check",
        });
      });
      await inContext(app, { tenantId: tenantB }, async (c) => {
        await expect(
          c.query(`UPDATE "Property" SET "localityId" = $2 WHERE "id" = $1`, [own, otherLocality]),
        ).rejects.toMatchObject({
          code: "23514",
          constraint: "Property_neighborhood_visible_check",
        });
      });
      // Otros campos no disparan el trigger (y por tanto no cuestan una consulta).
      await inContext(app, { tenantId: tenantB }, async (c) => {
        expect(
          (await c.query(`UPDATE "Property" SET "address" = 'Calle 11' WHERE "id" = $1`, [own]))
            .rowCount,
        ).toBe(1);
      });
    });

    it("la reasignacion por fusion de M3-05 sigue funcionando: el worker de un tenant (ve aprobados) pasa un barrio a su destino aprobado", async () => {
      const merged = await id(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId")
         VALUES ($1,'centro-fusionado','Centro fusionado','pending_review',$2) RETURNING "id"`,
        [locality, tenantB],
      );
      const prop = await id(
        `INSERT INTO "Property" ("tenantId","propertyTypeId","address","localityId","neighborhoodId") VALUES ($1,$2,'Calle 12',$3,$4) RETURNING "id"`,
        [tenantB, propertyType, locality, merged],
      );
      // El superadmin aprueba la fusion: el pendiente pasa a ser alias del destino aprobado.
      await migrator.query(
        `UPDATE "Neighborhood" SET "reviewStatus" = 'approved', "aliasOfId" = $2, "createdByTenantId" = NULL WHERE "id" = $1`,
        [merged, approved],
      );
      await inContext(app, { tenantId: tenantB }, async (c) => {
        const moved = await c.query(
          `UPDATE "Property" SET "neighborhoodId" = $2 WHERE "id" = $1 AND "neighborhoodId" = $3`,
          [prop, approved, merged],
        );
        expect(moved.rowCount).toBe(1);
      });
    });
  });

  describe("modelos de Sequelize (guard del ORM + bigint)", () => {
    it("crean y leen inventario dentro del contexto; el precio (bigint) vuelve como number", async () => {
      counter += 1;
      const price = 14_500_000_000; // > int4: un precio en centavos
      const result = await withTenantContext(appSequelize, tenantA, async () => {
        const property = await PropertyModel.create({
          tenantId: tenantA,
          propertyTypeId: propertyType,
          address: `Calle modelo ${counter}`,
          lat: -32.03,
          lng: -60.31,
          totalM2: 120,
        });
        const listing = await ListingModel.create({
          tenantId: tenantA,
          propertyId: property.id,
          operation: "sale",
          priceAmount: price,
          priceCurrency: "USD",
          expensesAmountArs: 120_000,
        });
        // Nace borrador (trigger de la 015); se publica con la transicion.
        await ListingModel.update(
          { status: "published" },
          { where: { id: listing.id, tenantId: tenantA } },
        );
        await ListingTranslationModel.create({
          tenantId: tenantA,
          listingId: listing.id,
          locale: "es",
          slug: `casa-modelo-${counter}`,
          title: "Casa modelo",
        });
        await ListingStatusHistoryModel.create({
          tenantId: tenantA,
          listingId: listing.id,
          fromStatus: "draft",
          toStatus: "published",
        });
        await PropertyAmenityModel.create({
          tenantId: tenantA,
          propertyId: property.id,
          amenityId: amenity,
        });
        const found = await ListingModel.findOne({ where: { id: listing.id, tenantId: tenantA } });
        return { found, propertyId: property.id };
      });
      expect(result.found?.priceAmount).toBe(price);
      expect(typeof result.found?.priceAmount).toBe("number");
      expect(result.found?.expensesAmountArs).toBe(120_000);
      expect(result.found?.status).toBe("published");
      // El `geo` generado se arma solo.
      expect(
        await scalar<number>(`SELECT (geo)[0] AS v FROM "Property" WHERE "id" = $1`, [
          result.propertyId,
        ]),
      ).toBe(-60.31);
    });

    it("el guard lanza si la consulta no lleva tenantId, y RLS mas una FK compuesta frenan una fila de otro tenant", async () => {
      await withTenantContext(appSequelize, tenantA, async () => {
        await expect(PropertyModel.findAll({})).rejects.toBeInstanceOf(TenantGuardError);
        await expect(ListingModel.findAll({ where: { operation: "sale" } })).rejects.toBeInstanceOf(
          TenantGuardError,
        );
        await expect(
          PropertyModel.create({
            tenantId: tenantB,
            propertyTypeId: propertyType,
            address: "Calle ajena 1",
          }),
        ).rejects.toBeInstanceOf(TenantGuardError);
      });
    });

    it("la base impone la maquina de estados aunque el modelo la intente saltear", async () => {
      await withTenantContext(appSequelize, tenantA, async () => {
        const property = await PropertyModel.create({
          tenantId: tenantA,
          propertyTypeId: propertyType,
          address: "Calle cerrada 1",
        });
        const listing = await ListingModel.create({
          tenantId: tenantA,
          propertyId: property.id,
          operation: "sale",
          priceAmount: 10,
          priceCurrency: "USD",
        });
        const where = { id: listing.id, tenantId: tenantA };
        await ListingModel.update({ status: "published" }, { where });
        await ListingModel.update({ status: "closed", closedReason: "sold" }, { where });
        await expect(
          ListingModel.update(
            { status: "published", closedReason: null },
            { where: { id: listing.id, tenantId: tenantA } },
          ),
        ).rejects.toThrow(/cerrada no se reabre ni se modifica/);
      });
    });
  });
});
