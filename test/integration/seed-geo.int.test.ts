import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type GeoSnapshot, loadGeoSnapshot } from "../../src/db/seeds/geo-snapshot.js";
import { seedGeo } from "../../src/db/seeds/seed-geo.js";
import { CATALOG_DEFAULTS } from "../../src/db/seeds/data/catalog-defaults.js";
import { isValidSlug } from "../../src/db/seeds/slug.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedGeo as seedGeoHelper } from "../../test-utils/seed-geo.js";

const execFileAsync = promisify(execFile);

const TABLES = [
  "Neighborhood",
  "Locality",
  "Department",
  "Province",
  "Country",
  "PropertyType",
  "Amenity",
  "RoomType",
];

/** Snapshot pequeno con los casos delicados: ñ, tildes, ç, ã, homonimos y el mismo id en dos fuentes. */
function fixtureSnapshot(): GeoSnapshot {
  return {
    version: 1,
    generatedAt: "2026-11-12T00:00:00.000Z",
    sources: {},
    counts: {},
    sha256: "0".repeat(64),
    countries: [
      {
        code: "AR",
        name: "Argentina",
        source: "georef",
        provinces: [
          {
            externalId: "30",
            name: "Entre Ríos",
            departments: [
              {
                externalId: "30015",
                name: "Concordia",
                localities: [
                  { externalId: "30015060", name: "Concordia" },
                  { externalId: "3001506005", name: "Concordia", category: "Entidad" },
                  { externalId: "30015070", name: "Cañada de Gómez" },
                ],
              },
            ],
          },
          {
            externalId: "82",
            name: "Santa Fe",
            departments: [
              {
                externalId: "82056",
                name: "Iriondo",
                localities: [{ externalId: "82056030", name: "Cañada de Gómez" }],
              },
            ],
          },
        ],
      },
      {
        code: "BR",
        name: "Brasil",
        source: "ibge",
        provinces: [
          {
            // Mismo externalId que la provincia 30 de Georef: unico solo por fuente.
            externalId: "30",
            name: "Santa Catarina Teste",
            departments: [
              {
                externalId: "42001",
                name: "São Miguel do Oeste",
                localities: [
                  { externalId: "4217303", name: "São Miguel do Oeste" },
                  { externalId: "4210001", name: "Maçaranduba" },
                  { externalId: "4211111", name: "Foz do Iguaçu" },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

describe("seed de ubicaciones y catalogos (Postgres real)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let app: Client;
  let sequelize: Sequelize;

  const scalar = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
    (await migrator.query<{ v: T }>(sql, params)).rows[0]!.v;
  const count = async (table: string): Promise<number> =>
    Number(await scalar<string>(`SELECT count(*) AS v FROM "${table}"`));
  const snapshotRows = async (table: string): Promise<string> =>
    JSON.stringify((await migrator.query(`SELECT * FROM "${table}" ORDER BY "id"`)).rows);

  /** Borra los catalogos entre pruebas (como migrator: el unico con acceso de escritura global). */
  const clean = async (): Promise<void> => {
    await migrator.query(`UPDATE "Neighborhood" SET "aliasOfId" = NULL`);
    await migrator.query(
      TABLES.map((t) => `DELETE FROM "${t}"`).join("; ") + `; DELETE FROM "Tenant"`,
    );
  };

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    sequelize = connectSequelize(pg.migratorUri);
  });

  afterAll(async () => {
    await app?.end();
    await migrator?.end();
    await sequelize?.close();
    await pg?.stop();
  });

  beforeEach(clean);

  describe("snapshot real del repo", () => {
    it("carga los conteos esperados del snapshot", async () => {
      const snapshot = loadGeoSnapshot();
      const result = await seedGeo(sequelize);
      const expected = Object.values(snapshot.counts).reduce(
        (sum, c) => ({
          provinces: sum.provinces + c.provinces,
          departments: sum.departments + c.departments,
          localities: sum.localities + c.localities,
        }),
        { provinces: 0, departments: 0, localities: 0 },
      );
      expect(await count("Country")).toBe(snapshot.countries.length);
      expect(await count("Province")).toBe(expected.provinces);
      expect(await count("Department")).toBe(expected.departments);
      expect(await count("Locality")).toBe(expected.localities);
      expect(result.provinces.inserted).toBe(expected.provinces);
      expect(result.localities.inserted).toBe(expected.localities);
      expect(await count("PropertyType")).toBe(CATALOG_DEFAULTS.PropertyType.length);
      expect(await count("Amenity")).toBe(CATALOG_DEFAULTS.Amenity.length);
      expect(await count("RoomType")).toBe(CATALOG_DEFAULTS.RoomType.length);
    });

    it("es idempotente: dos corridas dejan las mismas filas, con los mismos id y slugs", async () => {
      await seedGeo(sequelize);
      const before: Record<string, string> = {};
      for (const table of TABLES) before[table] = await snapshotRows(table);
      const second = await seedGeo(sequelize);
      for (const table of TABLES) expect(await snapshotRows(table)).toBe(before[table]);
      for (const level of [
        second.countries,
        second.provinces,
        second.departments,
        second.localities,
        ...Object.values(second.catalogs),
      ]) {
        expect(level.inserted).toBe(0);
        expect(level.updated).toBe(0);
      }
      expect(second.localities.unchanged).toBe(await count("Locality"));
    });

    it("la jerarquia esta completa y cada pais viene de su fuente", async () => {
      await seedGeo(sequelize);
      expect(
        await scalar<string>(`
          SELECT count(*) AS v FROM "Locality" l
            JOIN "Department" d ON d."id" = l."departmentId"
            JOIN "Province" p ON p."id" = d."provinceId"
            JOIN "Country" c ON c."id" = p."countryId"
           WHERE l."externalSource" = d."externalSource"
             AND d."externalSource" = p."externalSource"
             AND ((c."code" = 'AR' AND p."externalSource" = 'georef')
               OR (c."code" = 'BR' AND p."externalSource" = 'ibge'))`),
      ).toBe(String(await count("Locality")));
      // Ninguna fila queda huerfana ni sin padre del mismo pais.
      expect(
        await scalar<string>(`
          SELECT count(*) AS v FROM "Locality" l
           WHERE NOT EXISTS (SELECT 1 FROM "Department" d JOIN "Province" p ON p."id" = d."provinceId"
                              WHERE d."id" = l."departmentId")`),
      ).toBe("0");
    });

    it("todos los slugs son validos y los externalId unicos por fuente", async () => {
      await seedGeo(sequelize);
      for (const table of ["Province", "Department", "Locality"]) {
        const rows = (await migrator.query<{ slug: string }>(`SELECT "slug" FROM "${table}"`)).rows;
        expect(rows.every((r) => isValidSlug(r.slug))).toBe(true);
        expect(
          await scalar<string>(
            `SELECT count(*) - count(DISTINCT ("externalSource", "externalId")) AS v FROM "${table}"`,
          ),
        ).toBe("0");
      }
    });

    it("los homonimos de un departamento reciben slugs distintos y el primero conserva el limpio", async () => {
      await seedGeo(sequelize, { skipCatalogs: true });
      const rows = (
        await migrator.query<{ externalId: string; slug: string }>(
          `SELECT l."externalId", l."slug" FROM "Locality" l
             JOIN "Department" d ON d."id" = l."departmentId"
            WHERE d."externalId" = '30015' AND l."name" = 'Concordia' ORDER BY l."externalId"`,
        )
      ).rows;
      expect(rows).toEqual([
        { externalId: "30015060", slug: "concordia" },
        { externalId: "3001506005", slug: "concordia-3001506005" },
      ]);
    });

    it("los nombres con ñ y tildes se guardan tal cual y se buscan sin acentos", async () => {
      await seedGeo(sequelize, { skipCatalogs: true });
      const row = (
        await migrator.query<{ name: string; slug: string; nameNorm: string }>(
          `SELECT "name", "slug", "nameNorm" FROM "Locality" WHERE "externalId" = '82056030'`,
        )
      ).rows[0];
      expect(row).toEqual({
        name: "Cañada de Gómez",
        slug: "canada-de-gomez",
        nameNorm: "canada de gomez",
      });
    });
  });

  describe("snapshot de prueba (ñ, ã, ç, homonimos, dos fuentes)", () => {
    it("guarda ã y ç, slugs ascii y la busqueda tolerante a acentos", async () => {
      await seedGeo(sequelize, { snapshot: fixtureSnapshot(), skipCatalogs: true });
      const rows = (
        await migrator.query<{ name: string; slug: string; nameNorm: string }>(
          `SELECT "name", "slug", "nameNorm" FROM "Locality" WHERE "externalSource" = 'ibge' ORDER BY "externalId"`,
        )
      ).rows;
      expect(rows).toEqual([
        { name: "Maçaranduba", slug: "macaranduba", nameNorm: "macaranduba" },
        { name: "Foz do Iguaçu", slug: "foz-do-iguacu", nameNorm: "foz do iguacu" },
        {
          name: "São Miguel do Oeste",
          slug: "sao-miguel-do-oeste",
          nameNorm: "sao miguel do oeste",
        },
      ]);
      expect(
        await scalar<string>(
          `SELECT count(*) AS v FROM "Locality" WHERE "nameNorm" = catalog_norm('SAO MIGUEL do oeste')`,
        ),
      ).toBe("1");
    });

    it("el mismo externalId en fuentes distintas no choca (unico solo por fuente)", async () => {
      await seedGeo(sequelize, { snapshot: fixtureSnapshot(), skipCatalogs: true });
      expect(
        (
          await migrator.query<{ externalSource: string; name: string }>(
            `SELECT "externalSource", "name" FROM "Province" WHERE "externalId" = '30' ORDER BY 1`,
          )
        ).rows,
      ).toEqual([
        { externalSource: "georef", name: "Entre Ríos" },
        { externalSource: "ibge", name: "Santa Catarina Teste" },
      ]);
    });

    it("el mismo nombre en dos departamentos distintos conserva el slug limpio en cada uno", async () => {
      await seedGeo(sequelize, { snapshot: fixtureSnapshot(), skipCatalogs: true });
      const rows = (
        await migrator.query<{ slug: string }>(
          `SELECT "slug" FROM "Locality" WHERE "name" = 'Cañada de Gómez'`,
        )
      ).rows;
      expect(rows.map((r) => r.slug)).toEqual(["canada-de-gomez", "canada-de-gomez"]);
    });

    it("una correccion de nombre actualiza la fila (mismo id y mismo slug) y cuenta como actualizada", async () => {
      const snapshot = fixtureSnapshot();
      await seedGeo(sequelize, { snapshot, skipCatalogs: true });
      const before = (
        await migrator.query<{ id: string; slug: string }>(
          `SELECT "id", "slug" FROM "Locality" WHERE "externalId" = '4210001'`,
        )
      ).rows[0];

      const renamed = fixtureSnapshot();
      renamed.countries[1]!.provinces[0]!.departments[0]!.localities[1]!.name = "Maçaranduba Nova";
      const result = await seedGeo(sequelize, { snapshot: renamed, skipCatalogs: true });

      const after = (
        await migrator.query<{ id: string; slug: string; name: string }>(
          `SELECT "id", "slug", "name" FROM "Locality" WHERE "externalId" = '4210001'`,
        )
      ).rows[0];
      expect(after).toEqual({ ...before, name: "Maçaranduba Nova" });
      expect(result.localities).toEqual({ inserted: 0, updated: 1, unchanged: 6 });
    });

    it("una localidad nueva en una re-ejecucion se inserta sin tocar las existentes", async () => {
      await seedGeo(sequelize, { snapshot: fixtureSnapshot(), skipCatalogs: true });
      const extended = fixtureSnapshot();
      extended.countries[0]!.provinces[1]!.departments[0]!.localities.push({
        externalId: "82056040",
        name: "Villa Eloísa",
      });
      const result = await seedGeo(sequelize, { snapshot: extended, skipCatalogs: true });
      expect(result.localities).toEqual({ inserted: 1, updated: 0, unchanged: 7 });
      expect(await count("Locality")).toBe(8);
    });

    it("un lote chico (batchSize=1) da el mismo resultado que el lote por defecto", async () => {
      await seedGeo(sequelize, { snapshot: fixtureSnapshot(), skipCatalogs: true, batchSize: 1 });
      const small = await snapshotRows("Locality");
      await clean();
      await seedGeo(sequelize, { snapshot: fixtureSnapshot(), skipCatalogs: true });
      const strip = (json: string): unknown[] =>
        (JSON.parse(json) as Record<string, unknown>[]).map(
          ({ id: _id, departmentId: _d, createdAt: _c, updatedAt: _u, ...rest }) => rest,
        );
      expect(strip(small).sort(byExternalId)).toEqual(
        strip(await snapshotRows("Locality")).sort(byExternalId),
      );
    });

    it("una falla en una provincia deshace esa provincia y deja intactas las anteriores", async () => {
      const broken = fixtureSnapshot();
      // El segundo pais falla: un nombre vacio viola el CHECK de la tabla.
      broken.countries[1]!.provinces[0]!.departments[0]!.localities[0]!.name = " ";
      await expect(seedGeo(sequelize, { snapshot: broken, skipCatalogs: true })).rejects.toThrow();
      // Argentina (provincias anteriores, ya confirmadas) sigue completa.
      expect(
        await scalar<string>(
          `SELECT count(*) AS v FROM "Province" WHERE "externalSource" = 'georef'`,
        ),
      ).toBe("2");
      // La provincia que fallo no quedo a medias: ni ella ni sus hijos.
      expect(
        await scalar<string>(
          `SELECT count(*) AS v FROM "Province" WHERE "externalSource" = 'ibge'`,
        ),
      ).toBe("0");
      expect(
        await scalar<string>(
          `SELECT count(*) AS v FROM "Locality" WHERE "externalSource" = 'ibge'`,
        ),
      ).toBe("0");
    });
  });

  describe("barrios, alias y aprobaciones (no se pisan)", () => {
    it("el seed no crea barrios", async () => {
      await seedGeo(sequelize);
      expect(await count("Neighborhood")).toBe(0);
    });

    it("re-ejecutar (incluso con un nombre corregido) no toca barrios aprobados, alias ni pendientes", async () => {
      const snapshot = fixtureSnapshot();
      await seedGeo(sequelize, { snapshot, skipCatalogs: true });
      const locality = await scalar<string>(
        `SELECT "id" AS v FROM "Locality" WHERE "externalId" = '30015060'`,
      );
      const tenant = await scalar<string>(
        `INSERT INTO "Tenant" ("slug","timezone","status","siteApiKeyEnc")
         VALUES ('inmo-seed','America/Argentina/Cordoba','active','enc:k') RETURNING "id" AS v`,
      );
      const approved = await scalar<string>(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus")
         VALUES ($1,'centro','Centro','approved') RETURNING "id" AS v`,
        [locality],
      );
      await migrator.query(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","aliasOfId")
         VALUES ($1,'microcentro','Microcentro','approved',$2)`,
        [locality, approved],
      );
      await migrator.query(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId")
         VALUES ($1,'barrio-nuevo','Barrio Nuevo','pending_review',$2)`,
        [locality, tenant],
      );
      const before = await snapshotRows("Neighborhood");

      const corrected = fixtureSnapshot();
      corrected.countries[0]!.provinces[0]!.departments[0]!.localities[0]!.name =
        "Concordia (Centro)";
      corrected.countries[0]!.provinces[0]!.departments[0]!.name = "Concordia Corregido";
      await seedGeo(sequelize, { snapshot: corrected, skipCatalogs: true });
      await seedGeo(sequelize, { snapshot: corrected, skipCatalogs: true });

      expect(await snapshotRows("Neighborhood")).toBe(before);
      expect(
        await scalar<string>(`SELECT "name" AS v FROM "Locality" WHERE "id" = $1`, [locality]),
      ).toBe("Concordia (Centro)");
    });
  });

  describe("catalogos planos", () => {
    it("quedan con slugs estables; renombrar actualiza el texto sin duplicar", async () => {
      await seedGeo(sequelize, { snapshot: fixtureSnapshot() });
      const id = await scalar<string>(`SELECT "id" AS v FROM "PropertyType" WHERE "slug" = 'casa'`);
      await migrator.query(`UPDATE "PropertyType" SET "name" = 'Casa vieja' WHERE "slug" = 'casa'`);
      const result = await seedGeo(sequelize, { snapshot: fixtureSnapshot() });
      expect(result.catalogs.PropertyType).toEqual({
        inserted: 0,
        updated: 1,
        unchanged: CATALOG_DEFAULTS.PropertyType.length - 1,
      });
      expect(
        (await migrator.query(`SELECT "id","name" FROM "PropertyType" WHERE "slug" = 'casa'`)).rows,
      ).toEqual([{ id, name: "Casa" }]);
    });

    it("no borra lo que ya no esta en la lista (puede estar en uso)", async () => {
      await seedGeo(sequelize, { snapshot: fixtureSnapshot() });
      await migrator.query(`INSERT INTO "Amenity" ("slug","name") VALUES ('sauna','Sauna')`);
      await seedGeo(sequelize, { snapshot: fixtureSnapshot() });
      expect(
        await scalar<string>(`SELECT count(*) AS v FROM "Amenity" WHERE "slug" = 'sauna'`),
      ).toBe("1");
    });
  });

  describe("roles (RLS de M2-02 intacta)", () => {
    it("el seed corre como migrator: con el rol app falla con un mensaje claro y no escribe nada", async () => {
      const appSequelize = connectSequelize(pg.appUri);
      try {
        await expect(seedGeo(appSequelize, { snapshot: fixtureSnapshot() })).rejects.toThrow(
          /migrator/,
        );
      } finally {
        await appSequelize.close();
      }
      expect(await count("Province")).toBe(0);
    });

    it("el rol app solo puede leer las ubicaciones y catalogos sembrados", async () => {
      await seedGeo(sequelize);
      for (const table of [
        "Country",
        "Province",
        "Department",
        "Locality",
        "PropertyType",
        "Amenity",
        "RoomType",
      ]) {
        const visible = Number(
          (await app.query<{ n: string }>(`SELECT count(*) AS n FROM "${table}"`)).rows[0]!.n,
        );
        expect(visible).toBe(await count(table));
        expect(visible).toBeGreaterThan(0);
      }
      const insert = await app
        .query(
          `INSERT INTO "Province" ("countryId","externalSource","externalId","slug","name")
                SELECT "id",'georef','99','intruso','Intruso' FROM "Country" LIMIT 1`,
        )
        .then(
          () => null,
          (error: { code?: string }) => error,
        );
      expect(insert?.code).toBe("42501");
      expect((await app.query(`UPDATE "Locality" SET "name" = 'x'`)).rowCount).toBe(0);
      expect((await app.query(`DELETE FROM "Locality"`)).rowCount).toBe(0);
      expect(await count("Province")).not.toBe(0);
      expect(await scalar<string>(`SELECT count(*) AS v FROM "Locality" WHERE "name" = 'x'`)).toBe(
        "0",
      );
    });

    it("el CLI `db:seed:geo` usa MIGRATOR_DATABASE_URL, siembra y es idempotente; sin la variable falla", async () => {
      const run = (env: Record<string, string>) =>
        execFileAsync(process.execPath, ["--import", "tsx", "src/db/seeds/seed-geo-cli.ts"], {
          cwd: fileURLToPath(new URL("../..", import.meta.url)),
          env: { ...process.env, MIGRATOR_DATABASE_URL: "", ...env },
        });
      const first = await run({ MIGRATOR_DATABASE_URL: pg.migratorUri });
      expect(first.stderr).toContain("Entre Ríos");
      const total = await count("Locality");
      expect(total).toBeGreaterThan(1000);
      await run({ MIGRATOR_DATABASE_URL: pg.migratorUri });
      expect(await count("Locality")).toBe(total);
      await expect(run({})).rejects.toMatchObject({ code: 1 });
      // Con la URL del rol app el CLI se niega a sembrar.
      await expect(run({ MIGRATOR_DATABASE_URL: pg.appUri })).rejects.toMatchObject({ code: 1 });
    });

    it("el helper de test-utils siembra con el migrator del Postgres de pruebas y es idempotente", async () => {
      const first = await seedGeoHelper(pg);
      const second = await seedGeoHelper(pg.migratorUri);
      expect(first.localities.inserted).toBeGreaterThan(0);
      expect(second.localities.inserted).toBe(0);
      expect(second.localities.unchanged).toBe(first.localities.inserted);
    });
  });
});

function byExternalId(a: unknown, b: unknown): number {
  const x = (a as { externalId: string }).externalId;
  const y = (b as { externalId: string }).externalId;
  return x.localeCompare(y);
}
