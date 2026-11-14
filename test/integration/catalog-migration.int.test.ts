import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMigrator } from "../../src/db/migrator.js";
import { connectSequelize, MIGRATIONS_AFTER_017 } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

const CATALOG_TABLES = [
  "Amenity",
  "Country",
  "Department",
  "Locality",
  "Neighborhood",
  "PropertyType",
  "Province",
  "RoomType",
];

describe("migracion 013 · catalogos globales (Postgres real)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let tenantA: string;
  let tenantB: string;
  let locality: string;
  let otherLocality: string;

  const tables = async (): Promise<string[]> =>
    (
      await migrator.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1) ORDER BY 1`,
        [CATALOG_TABLES],
      )
    ).rows.map((row) => row.tablename);

  const scalar = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
    (await migrator.query<{ v: T }>(sql, params)).rows[0]!.v;

  /** Ejecuta la sentencia y devuelve el error de Postgres (codigo y restriccion) o `null`. */
  const failure = async (
    sql: string,
    params: unknown[] = [],
  ): Promise<{ code?: string; constraint?: string } | null> => {
    // Autocommit: cada sentencia es su propia transaccion, asi que un error no deja nada a medias.
    try {
      await migrator.query(sql, params);
      return null;
    } catch (error) {
      return error as { code?: string; constraint?: string };
    }
  };

  const neighborhood = (
    slug: string,
    name: string,
    status: string,
    createdBy: string | null,
    options: { alias?: string | null; locality?: string } = {},
  ) =>
    migrator.query<{ id: string }>(
      `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId","aliasOfId")
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING "id"`,
      [options.locality ?? locality, slug, name, status, createdBy, options.alias ?? null],
    );

  beforeAll(async () => {
    pg = await startPostgres({ migrate: false });
    migrator = await pg.connect("migrator");
    sequelize = connectSequelize(pg.migratorUri);
    await createMigrator(sequelize).up();
    const tenant = async (slug: string) =>
      (
        await migrator.query<{ id: string }>(
          `INSERT INTO "Tenant" ("slug","timezone") VALUES ($1,'America/Argentina/Cordoba') RETURNING "id"`,
          [slug],
        )
      ).rows[0]!.id;
    tenantA = await tenant("m013-a");
    tenantB = await tenant("m013-b");
    const country = await scalar<string>(
      `INSERT INTO "Country" ("code","name") VALUES ('AR','Argentina') RETURNING "id" AS v`,
    );
    const province = await scalar<string>(
      `INSERT INTO "Province" ("countryId","externalSource","externalId","slug","name")
       VALUES ($1,'georef','30','entre-rios','Entre Ríos') RETURNING "id" AS v`,
      [country],
    );
    const department = await scalar<string>(
      `INSERT INTO "Department" ("provinceId","externalSource","externalId","slug","name")
       VALUES ($1,'georef','30113','parana','Paraná') RETURNING "id" AS v`,
      [province],
    );
    const insertLocality = (externalId: string, slug: string, name: string) =>
      scalar<string>(
        `INSERT INTO "Locality" ("departmentId","externalSource","externalId","slug","name")
         VALUES ($1,'georef',$2,$3,$4) RETURNING "id" AS v`,
        [department, externalId, slug, name],
      );
    locality = await insertLocality("3011301", "oro-verde", "Oro Verde");
    otherLocality = await insertLocality("3011302", "crespo", "Crespo");
  });

  afterAll(async () => {
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  it("up: crea las 8 tablas con RLS habilitado y forzado, todas del migrator", async () => {
    expect(await tables()).toEqual(CATALOG_TABLES);
    const { rows } = await migrator.query<{
      relname: string;
      rls: boolean;
      force: boolean;
      owner: string;
    }>(
      `SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS force, pg_get_userbyid(c.relowner) AS owner
       FROM pg_class c WHERE c.relname = ANY($1) AND c.relkind = 'r' ORDER BY 1`,
      [CATALOG_TABLES],
    );
    expect(rows.map((r) => [r.relname, r.rls, r.force, r.owner])).toEqual(
      CATALOG_TABLES.map((t) => [t, true, true, "migrator"]),
    );
  });

  describe("catalog_norm", () => {
    it.each([
      ["Ñandú", "nandu"],
      ["Ñu", "nu"],
      ["Çarlos", "carlos"],
      ["São José", "sao jose"],
      ["Pingüino", "pinguino"],
      ["ÜBER", "uber"],
      ["  Villa   La  Ñata ", "villa la nata"],
      ["Paraná", "parana"],
      ["Córdoba", "cordoba"],
      ["Concepción del Uruguay", "concepcion del uruguay"],
    ])("%j -> %j", async (input, expected) => {
      expect(await scalar<string>(`SELECT catalog_norm($1) AS v`, [input])).toBe(expected);
    });

    it("es idempotente, inmutable y nula ante nulo", async () => {
      expect(await scalar<string>(`SELECT catalog_norm(catalog_norm('Ñandú  ÜBER')) AS v`)).toBe(
        "nandu uber",
      );
      expect(
        await scalar<string>(`SELECT provolatile AS v FROM pg_proc WHERE proname = 'catalog_norm'`),
      ).toBe("i");
      expect(await scalar<string | null>(`SELECT catalog_norm(NULL) AS v`)).toBeNull();
    });

    it("nameNorm se genera solo y se mantiene al cambiar el nombre", async () => {
      const id = (await neighborhood("generado", "Villa Ñandú", "approved", null)).rows[0]!.id;
      expect(
        await scalar<string>(`SELECT "nameNorm" AS v FROM "Neighborhood" WHERE "id" = $1`, [id]),
      ).toBe("villa nandu");
      await migrator.query(`UPDATE "Neighborhood" SET "name" = 'Villa Çarlos' WHERE "id" = $1`, [
        id,
      ]);
      expect(
        await scalar<string>(`SELECT "nameNorm" AS v FROM "Neighborhood" WHERE "id" = $1`, [id]),
      ).toBe("villa carlos");
      // No se puede escribir a mano: es una columna generada.
      expect(
        (await failure(`UPDATE "Neighborhood" SET "nameNorm" = 'x' WHERE "id" = $1`, [id]))?.code,
      ).toBe("428C9");
      await migrator.query(`DELETE FROM "Neighborhood" WHERE "id" = $1`, [id]);
    });
  });

  describe("busqueda tolerante (unaccent + pg_trgm)", () => {
    beforeAll(async () => {
      for (const [slug, name] of [
        ["villa-nandu", "Villa Ñandú"],
        ["barrio-sao-jose", "São José"],
        ["los-pinguinos", "Los Pingüinos"],
        ["centro-trgm", "Centro"],
      ] as const) {
        await neighborhood(slug, name, "approved", null);
      }
    });

    it.each([
      ["villa nandu", "Villa Ñandú"],
      ["VILLA ÑANDÚ", "Villa Ñandú"],
      ["vila nandu", "Villa Ñandú"],
      ["sao jose", "São José"],
      ["pinguinos", "Los Pingüinos"],
    ])("%j encuentra %j por similitud", async (query, expected) => {
      const { rows } = await migrator.query<{ name: string }>(
        `SELECT "name" FROM "Neighborhood" WHERE "nameNorm" % catalog_norm($1)
         ORDER BY similarity("nameNorm", catalog_norm($1)) DESC LIMIT 1`,
        [query],
      );
      expect(rows[0]?.name).toBe(expected);
    });

    it("los indices GIN trigram existen y el planificador los usa", async () => {
      const { rows } = await migrator.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes
         WHERE indexname IN ('Locality_nameNorm_trgm_idx','Neighborhood_nameNorm_trgm_idx') ORDER BY 1`,
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.indexdef).toMatch(/USING gin \("nameNorm" gin_trgm_ops\)/);
      }
      // Con pocas filas el planificador prefiere el seq scan: se lo desalienta para ver el indice elegible.
      await migrator.query("BEGIN");
      try {
        await migrator.query(`SET LOCAL enable_seqscan = off`);
        const plan = (
          await migrator.query<{ "QUERY PLAN": string }>(
            `EXPLAIN SELECT 1 FROM "Neighborhood" WHERE "nameNorm" % catalog_norm('villa nandu')`,
          )
        ).rows
          .map((row) => row["QUERY PLAN"])
          .join("\n");
        expect(plan).toContain("Neighborhood_nameNorm_trgm_idx");
        const planLocality = (
          await migrator.query<{ "QUERY PLAN": string }>(
            `EXPLAIN SELECT 1 FROM "Locality" WHERE "nameNorm" % catalog_norm('oro verde')`,
          )
        ).rows
          .map((row) => row["QUERY PLAN"])
          .join("\n");
        expect(planLocality).toContain("Locality_nameNorm_trgm_idx");
      } finally {
        await migrator.query("ROLLBACK");
      }
    });
  });

  describe("CHECK y UNIQUE de las ubicaciones", () => {
    it("rechaza una fuente externa invalida y un externalId repetido por fuente", async () => {
      const province = await scalar<string>(`SELECT "id" AS v FROM "Province" LIMIT 1`);
      const insert = (source: string, externalId: string, slug: string) =>
        failure(
          `INSERT INTO "Department" ("provinceId","externalSource","externalId","slug","name")
           VALUES ($1,$2,$3,$4,'Nombre')`,
          [province, source, externalId, slug],
        );
      expect((await insert("manual", "9", "uno"))?.constraint).toBe(
        "Department_externalSource_check",
      );
      expect((await insert("georef", "30113", "otro-slug"))?.constraint).toBe(
        "Department_external_key",
      );
      // Misma clave externa pero otra fuente: es otra entidad (Georef e IBGE no comparten codigos).
      expect(await insert("ibge", "30113", "ibge-uno")).toBeNull();
    });

    it("el slug es unico dentro de su padre y tiene formato valido", async () => {
      const department = await scalar<string>(
        `SELECT "id" AS v FROM "Department" WHERE "slug" = 'parana'`,
      );
      const insert = (slug: string, externalId: string) =>
        failure(
          `INSERT INTO "Locality" ("departmentId","externalSource","externalId","slug","name")
           VALUES ($1,'georef',$2,$3,'Nombre')`,
          [department, externalId, slug],
        );
      expect((await insert("oro-verde", "x1"))?.constraint).toBe("Locality_departmentId_slug_key");
      expect((await insert("Con Mayusculas", "x2"))?.constraint).toBe("Locality_slug_format_check");
      expect((await insert("doble--guion", "x3"))?.constraint).toBe("Locality_slug_format_check");
    });

    it("el pais admite solo los codigos del enum y es unico", async () => {
      expect(
        (await failure(`INSERT INTO "Country" ("code","name") VALUES ('UY','Uruguay')`))
          ?.constraint,
      ).toBe("Country_code_check");
      expect(
        (await failure(`INSERT INTO "Country" ("code","name") VALUES ('AR','Otra')`))?.constraint,
      ).toBe("Country_code_key");
    });

    it("los catalogos planos tienen slug unico y formato valido", async () => {
      await migrator.query(`INSERT INTO "PropertyType" ("slug","name") VALUES ('casa','Casa')`);
      expect(
        (await failure(`INSERT INTO "PropertyType" ("slug","name") VALUES ('casa','Otra casa')`))
          ?.constraint,
      ).toBe("PropertyType_slug_key");
      expect(
        (await failure(`INSERT INTO "Amenity" ("slug","name") VALUES ('Mal Slug','X')`))
          ?.constraint,
      ).toBe("Amenity_slug_format_check");
      expect(
        (await failure(`INSERT INTO "RoomType" ("slug","name") VALUES ('vacio','  ')`))?.constraint,
      ).toBe("RoomType_name_check");
    });

    it("la FK a la fila padre es obligatoria y no admite borrarla con hijos (RESTRICT)", async () => {
      expect(
        (
          await failure(
            `INSERT INTO "Province" ("countryId","externalSource","externalId","slug","name")
             VALUES (gen_random_uuid(),'georef','77','huerfana','Huerfana')`,
          )
        )?.code,
      ).toBe("23503");
      expect((await failure(`DELETE FROM "Country"`))?.code).toBe("23503");
    });
  });

  describe("Neighborhood · CHECK, unicos parciales y alias", () => {
    it("rechaza un estado de revision invalido", async () => {
      expect(
        await neighborhood("x", "Nombre", "borrado", tenantA).catch(
          (e: { constraint: string }) => e,
        ),
      ).toMatchObject({ constraint: "Neighborhood_reviewStatus_check" });
    });

    it("un pendiente exige creador; un aprobado puede no tenerlo (seed)", async () => {
      await expect(
        neighborhood("sin-creador", "Sin creador", "pending_review", null),
      ).rejects.toMatchObject({
        constraint: "Neighborhood_pending_creator_check",
      });
      await neighborhood("del-seed", "Del seed", "approved", null);
    });

    it("el nombre tiene entre 2 y 80 caracteres", async () => {
      await expect(neighborhood("corto", "A", "approved", null)).rejects.toMatchObject({
        constraint: "Neighborhood_name_check",
      });
      await expect(neighborhood("largo", "A".repeat(81), "approved", null)).rejects.toMatchObject({
        constraint: "Neighborhood_name_check",
      });
    });

    it("aprobados: unico (localityId, nameNorm) aunque cambien tildes y mayusculas; otra localidad si", async () => {
      await neighborhood("las-flores", "Las Flores", "approved", null);
      await migrator.query("BEGIN");
      try {
        await expect(
          neighborhood("las-flores-2", "LAS FLORES", "approved", null),
        ).rejects.toMatchObject({
          constraint: "Neighborhood_approved_name_key",
        });
      } finally {
        await migrator.query("ROLLBACK");
      }
      await neighborhood("las-flores", "Las Flores", "approved", null, { locality: otherLocality });
      // Mismo nombre normalizado con distinta tilde.
      await neighborhood("el-pinar", "El Piñar", "approved", null);
      await expect(neighborhood("el-pinar-2", "EL PINAR", "approved", null)).rejects.toMatchObject({
        constraint: "Neighborhood_approved_name_key",
      });
    });

    it("pendientes: unico (localityId, nameNorm, creador): dos tenants pueden proponer el mismo nombre", async () => {
      await neighborhood("propuesto", "Propuesto", "pending_review", tenantA);
      await neighborhood("propuesto", "Propuesto", "pending_review", tenantB);
      await expect(
        neighborhood("propuesto-2", "PROPUESTO", "pending_review", tenantA),
      ).rejects.toMatchObject({
        constraint: "Neighborhood_pending_name_key",
      });
    });

    it("un pendiente no choca con un aprobado del mismo nombre (no se filtra la existencia de ajenos)", async () => {
      await neighborhood("aprobado-x", "Aprobado Equis", "approved", null);
      await neighborhood("aprobado-x", "Aprobado Equis", "pending_review", tenantA);
    });

    it("no puede ser alias de si mismo", async () => {
      const id = (await neighborhood("auto", "Auto Alias", "approved", null)).rows[0]!.id;
      expect(
        (await failure(`UPDATE "Neighborhood" SET "aliasOfId" = "id" WHERE "id" = $1`, [id]))
          ?.constraint,
      ).toBe("Neighborhood_not_own_alias_check");
    });

    it("no puede ser alias de otro alias, ni un barrio con alias volverse alias; el alias es de la misma localidad", async () => {
      const target = (await neighborhood("destino", "Destino", "approved", null)).rows[0]!.id;
      const alias = (
        await neighborhood("alias-uno", "Alias Uno", "approved", null, { alias: target })
      ).rows[0]!.id;
      // Alias de un alias.
      expect(
        (
          await failure(
            `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","aliasOfId")
         VALUES ($1,'alias-dos','Alias Dos','approved',$2)`,
            [locality, alias],
          )
        )?.constraint,
      ).toBe("Neighborhood_alias_chain_check");
      // El destino ya tiene alias: no puede pasar a ser alias.
      const other = (await neighborhood("otro-destino", "Otro Destino", "approved", null)).rows[0]!
        .id;
      expect(
        (
          await failure(`UPDATE "Neighborhood" SET "aliasOfId" = $1 WHERE "id" = $2`, [
            other,
            target,
          ])
        )?.constraint,
      ).toBe("Neighborhood_alias_chain_check");
      // Otra localidad.
      expect(
        (
          await failure(
            `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","aliasOfId")
           VALUES ($1,'alias-lejano','Alias Lejano','approved',$2)`,
            [otherLocality, target],
          )
        )?.constraint,
      ).toBe("Neighborhood_alias_locality_check");
    });

    // Migracion 014: un alias aprobado puede compartir el nombre de su destino; nunca de otro barrio distinto.
    it("014 · un alias puede llamarse igual que su destino y varios alias con ese nombre pueden apuntar al mismo destino; el unico de aprobados sigue valiendo para los no alias", async () => {
      const target = (await neighborhood("centro-014", "Centro 014", "approved", null)).rows[0]!.id;
      await neighborhood("centro-014-alias", "CENTRO 014", "approved", null, { alias: target });
      await neighborhood("centro-014-alias-2", "centro 014", "approved", null, { alias: target });
      await neighborhood("dup-014", "Dup 014", "approved", null);
      expect(
        (
          await failure(
            `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus")
           VALUES ($1,'dup-014-b','dup 014','approved')`,
            [locality],
          )
        )?.constraint,
      ).toBe("Neighborhood_approved_name_key");
    });

    it("014 · ambiguedad: un alias no puede compartir el nombre de un aprobado que no es su destino, ni un no alias estrenar el nombre de un alias de otro destino", async () => {
      const x = (await neighborhood("amb-x", "Amb X", "approved", null)).rows[0]!.id;
      const y = (await neighborhood("amb-y", "Amb Y", "approved", null)).rows[0]!.id;
      // Alias con el nombre de Y apuntando a X: ambiguo.
      expect(
        (
          await failure(
            `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","aliasOfId")
           VALUES ($1,'amb-alias-y','AMB Y','approved',$2)`,
            [locality, x],
          )
        )?.constraint,
      ).toBe("Neighborhood_name_ambiguity_check");
      // Alias valido de X; luego un no alias con el nombre del alias: ambiguo.
      await neighborhood("amb-alias", "Amb Viejo", "approved", null, { alias: x });
      expect(
        (
          await failure(
            `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus")
           VALUES ($1,'amb-viejo','amb viejo','approved')`,
            [locality],
          )
        )?.constraint,
      ).toBe("Neighborhood_name_ambiguity_check");
      // Un segundo alias con el mismo nombre pero hacia OTRO destino: ambiguo.
      expect(
        (
          await failure(
            `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","aliasOfId")
           VALUES ($1,'amb-alias-2','Amb Viejo','approved',$2)`,
            [locality, y],
          )
        )?.constraint,
      ).toBe("Neighborhood_name_ambiguity_check");
      // Los pendientes no cuentan (cada tenant ve solo lo suyo): no hay ambiguedad que controlar.
      expect(
        await failure(
          `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId")
           VALUES ($1,'amb-pend','Amb Viejo','pending_review',$2)`,
          [locality, tenantA],
        ),
      ).toBeNull();
      // En otra localidad el mismo nombre es libre.
      expect(
        await failure(
          `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus")
           VALUES ($1,'amb-viejo','Amb Viejo','approved')`,
          [otherLocality],
        ),
      ).toBeNull();
    });

    it("no se puede borrar un barrio que tiene alias (ON DELETE RESTRICT)", async () => {
      const target = await scalar<string>(
        `SELECT "aliasOfId" AS v FROM "Neighborhood" WHERE "slug" = 'alias-uno'`,
      );
      expect((await failure(`DELETE FROM "Neighborhood" WHERE "id" = $1`, [target]))?.code).toBe(
        "23503",
      );
    });

    it("indices B-tree en las FK y parciales de Neighborhood", async () => {
      const names = (
        await migrator.query<{ indexname: string }>(
          `SELECT indexname FROM pg_indexes WHERE tablename IN ('Province','Department','Locality','Neighborhood')
           ORDER BY 1`,
        )
      ).rows.map((r) => r.indexname);
      for (const expected of [
        "Province_countryId_idx",
        "Department_provinceId_idx",
        "Locality_departmentId_idx",
        "Neighborhood_localityId_idx",
        "Neighborhood_aliasOfId_idx",
        "Neighborhood_createdByTenantId_idx",
        "Neighborhood_approved_name_key",
        "Neighborhood_pending_name_key",
      ]) {
        expect(names).toContain(expected);
      }
    });
  });

  it("no agrega funciones SECURITY DEFINER", async () => {
    expect(
      await scalar<number>(
        `SELECT count(*)::int AS v FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.prosecdef AND p.proname NOT LIKE 'auth\\_lookup\\_%' AND p.proname <> 'site_lookup_key'`,
      ),
    ).toBe(0);
  });

  it("down de 014 restaura el unico original (sin alias con el nombre de su destino) y up lo vuelve a aplicar", async () => {
    // Estado del test anterior: hay alias que repiten el nombre de su destino; para revertir hay que quitarlos.
    await migrator.query(
      `DELETE FROM "Neighborhood" WHERE "aliasOfId" IS NOT NULL AND "nameNorm" IN
         (SELECT t."nameNorm" FROM "Neighborhood" t WHERE t."aliasOfId" IS NULL)`,
    );
    const api = createMigrator(sequelize);
    // La 017 (TenantSite), la 016 y la 015 (inventario) van encima de la 014: se revierten primero.
    const reverted = await api.down({ step: 4 + MIGRATIONS_AFTER_017.length });
    expect(reverted.map((m) => m.name)).toEqual([
      ...[...MIGRATIONS_AFTER_017].reverse(),
      "017-tenant-site",
      "016-property-media-unique",
      "015-inventory",
      "014-catalog-alias-names",
    ]);
    const indexes = async () =>
      (
        await migrator.query<{ indexname: string; indexdef: string }>(
          `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'Neighborhood'`,
        )
      ).rows;
    const reverted_ = await indexes();
    expect(
      reverted_.find((r) => r.indexname === "Neighborhood_approved_name_key")?.indexdef,
    ).not.toMatch(/aliasOfId/);
    expect(
      await scalar<number>(
        `SELECT count(*)::int AS v FROM pg_proc WHERE proname = 'neighborhood_validate_name_ambiguity'`,
      ),
    ).toBe(0);
    const applied = await api.up();
    expect(applied.map((m) => m.name)).toEqual([
      "014-catalog-alias-names",
      "015-inventory",
      "016-property-media-unique",
      "017-tenant-site",
      ...MIGRATIONS_AFTER_017,
    ]);
    const restored = await indexes();
    expect(
      restored.find((r) => r.indexname === "Neighborhood_approved_name_key")?.indexdef,
    ).toMatch(/aliasOfId/);
  });

  it("down quita las tablas y las funciones; up las restaura", async () => {
    const api = createMigrator(sequelize);
    const reverted = await api.down({ step: 5 + MIGRATIONS_AFTER_017.length });
    expect(reverted.map((m) => m.name)).toEqual([
      ...[...MIGRATIONS_AFTER_017].reverse(),
      "017-tenant-site",
      "016-property-media-unique",
      "015-inventory",
      "014-catalog-alias-names",
      "013-catalog",
    ]);
    expect(await tables()).toEqual([]);
    expect(
      await scalar<number>(
        `SELECT count(*)::int AS v FROM pg_proc WHERE proname IN ('catalog_norm','neighborhood_validate_alias')`,
      ),
    ).toBe(0);
    const applied = await api.up();
    expect(applied.map((m) => m.name)).toEqual([
      "013-catalog",
      "014-catalog-alias-names",
      "015-inventory",
      "016-property-media-unique",
      "017-tenant-site",
      ...MIGRATIONS_AFTER_017,
    ]);
    expect(await tables()).toEqual(CATALOG_TABLES);
  });
});
