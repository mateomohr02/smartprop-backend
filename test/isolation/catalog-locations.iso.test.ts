import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NeighborhoodModel } from "../../src/db/models/index.js";
import { withSuperadminContext, withTenantContext } from "../../src/shared/tenancy/index.js";
import {
  countRows,
  expectSqlState,
  inContext,
  type RawContext,
} from "../../test-utils/db-context.js";
import { startIsolationWorld } from "../../test-utils/isolation-world.js";

/**
 * Catalogos globales de D9 (M2-02): barrios pendientes visibles solo para su creador y el superadmin, y
 * ubicaciones/catalogos de solo lectura para los tenants. Dos tenants, Postgres real, rol `app`.
 * Las escrituras de los tenants fuera de politica fallan con 42501 (INSERT) o afectan 0 filas (UPDATE/DELETE:
 * RLS no devuelve error, simplemente no ve la fila).
 */
const world = await startIsolationWorld();

afterAll(async () => {
  await world.stop();
});

const LOCATION_TABLES = [
  "Country",
  "Province",
  "Department",
  "Locality",
  "PropertyType",
  "Amenity",
  "RoomType",
] as const;

interface Ids {
  country: string;
  province: string;
  department: string;
  locality: string;
  approved: string;
  pendingA: string;
  pendingB: string;
  propertyType: string;
}
let ids: Ids;

async function one(sql: string, params: unknown[] = []): Promise<string> {
  const { rows } = await world.migrator.query<{ id: string }>(sql, params);
  return rows[0]!.id;
}

beforeAll(async () => {
  const country = await one(
    `INSERT INTO "Country" ("code","name") VALUES ('AR','Argentina') RETURNING "id"`,
  );
  const province = await one(
    `INSERT INTO "Province" ("countryId","externalSource","externalId","slug","name")
     VALUES ($1,'georef','30','entre-rios','Entre Ríos') RETURNING "id"`,
    [country],
  );
  const department = await one(
    `INSERT INTO "Department" ("provinceId","externalSource","externalId","slug","name")
     VALUES ($1,'georef','30113','parana','Paraná') RETURNING "id"`,
    [province],
  );
  const locality = await one(
    `INSERT INTO "Locality" ("departmentId","externalSource","externalId","slug","name")
     VALUES ($1,'georef','30113010','oro-verde','Oro Verde') RETURNING "id"`,
    [department],
  );
  const approved = await one(
    `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus")
     VALUES ($1,'centro','Centro','approved') RETURNING "id"`,
    [locality],
  );
  const pendingA = await one(
    `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId")
     VALUES ($1,'villa-nandu','Villa Ñandú','pending_review',$2) RETURNING "id"`,
    [locality, world.seed.a.id],
  );
  const pendingB = await one(
    `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId")
     VALUES ($1,'barrio-ceibo','Barrio Ceibo','pending_review',$2) RETURNING "id"`,
    [locality, world.seed.b.id],
  );
  const propertyType = await one(
    `INSERT INTO "PropertyType" ("slug","name") VALUES ('casa','Casa') RETURNING "id"`,
  );
  await world.migrator.query(
    `INSERT INTO "Amenity" ("slug","name") VALUES ('parrilla','Parrilla');
     INSERT INTO "RoomType" ("slug","name") VALUES ('dormitorio','Dormitorio');`,
  );
  ids = { country, province, department, locality, approved, pendingA, pendingB, propertyType };
});

const ctxA = (): RawContext => ({ tenantId: world.seed.a.id });
const ctxB = (): RawContext => ({ tenantId: world.seed.b.id });

async function visibleNames(ctx: RawContext | null): Promise<string[]> {
  return inContext(world.appClient, ctx, async (client) => {
    const { rows } = await client.query<{ name: string }>(
      `SELECT "name" FROM "Neighborhood" WHERE "localityId" = $1 ORDER BY "name"`,
      [ids.locality],
    );
    return rows.map((row) => row.name);
  });
}

describe("barrios pendientes · visibilidad (D9, ampliacion 2026-11-12)", () => {
  it("A ve los aprobados y su pendiente, pero no el de B", async () => {
    expect(await visibleNames(ctxA())).toEqual(["Centro", "Villa Ñandú"]);
  });

  it("B ve los aprobados y su pendiente, pero no el de A", async () => {
    expect(await visibleNames(ctxB())).toEqual(["Barrio Ceibo", "Centro"]);
  });

  it("B no ve el pendiente de A por id (0 filas: el servicio responde 404)", async () => {
    await inContext(world.appClient, ctxB(), async (client) => {
      const { rows } = await client.query(`SELECT 1 FROM "Neighborhood" WHERE "id" = $1`, [
        ids.pendingA,
      ]);
      expect(rows).toEqual([]);
    });
  });

  it("B no ve el nombre de A en la busqueda por similitud (pg_trgm + unaccent), A si", async () => {
    const search = (ctx: RawContext) =>
      inContext(world.appClient, ctx, async (client) => {
        const { rows } = await client.query<{ name: string }>(
          `SELECT "name" FROM "Neighborhood"
           WHERE "nameNorm" % catalog_norm($1) OR "nameNorm" LIKE '%' || catalog_norm($1) || '%'`,
          ["villa ñandu"],
        );
        return rows.map((row) => row.name);
      });
    expect(await search(ctxB())).toEqual([]);
    expect(await search(ctxA())).toEqual(["Villa Ñandú"]);
  });

  it("el superadmin ve todos los barrios, pendientes de cualquier tenant incluidos", async () => {
    expect(await visibleNames({ role: "superadmin" })).toEqual([
      "Barrio Ceibo",
      "Centro",
      "Villa Ñandú",
    ]);
  });

  it("system solo ve los aprobados (no se amplia D20), aunque lleve app.tenant_id", async () => {
    expect(await visibleNames({ role: "system" })).toEqual(["Centro"]);
    expect(await visibleNames({ role: "system", tenantId: world.seed.a.id })).toEqual(["Centro"]);
  });

  it("el superadmin con app.tenant_id de A tampoco hereda el aislamiento de A: sigue siendo el rol de superadmin", async () => {
    expect(await visibleNames({ role: "superadmin", tenantId: world.seed.a.id })).toEqual([
      "Barrio Ceibo",
      "Centro",
      "Villa Ñandú",
    ]);
  });

  it("sin contexto (app.tenant_id vacio) solo se ven los aprobados: falla cerrado", async () => {
    expect(await visibleNames(null)).toEqual(["Centro"]);
    expect(await visibleNames({})).toEqual(["Centro"]);
  });

  it("al aprobarlo el superadmin, el barrio de A pasa a ser visible para B", async () => {
    await inContext(world.appClient, { role: "superadmin" }, async (client) => {
      const { rowCount } = await client.query(
        `UPDATE "Neighborhood" SET "reviewStatus" = 'approved' WHERE "id" = $1`,
        [ids.pendingA],
      );
      expect(rowCount).toBe(1);
      await client.query(
        `SELECT set_config('app.role', '', true), set_config('app.tenant_id', $1, true)`,
        [world.seed.b.id],
      );
      expect(await countRows(client, "Neighborhood", `"id" = '${ids.pendingA}'`)).toBe(1);
    });
    // ROLLBACK de inContext: vuelve a ser pendiente y B deja de verlo.
    expect(await visibleNames(ctxB())).toEqual(["Barrio Ceibo", "Centro"]);
  });
});

describe("barrios · escritura de un tenant", () => {
  const insertNeighborhood = (
    ctx: RawContext,
    values: {
      slug: string;
      name: string;
      status: string;
      createdBy: string | null;
      aliasOf?: string | null;
    },
  ) =>
    inContext(world.appClient, ctx, (client) =>
      client.query(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId","aliasOfId")
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING "id"`,
        [
          ids.locality,
          values.slug,
          values.name,
          values.status,
          values.createdBy,
          values.aliasOf ?? null,
        ],
      ),
    );

  it("A propone un barrio pendiente propio y lo ve (INSERT ... RETURNING)", async () => {
    const result = await insertNeighborhood(ctxA(), {
      slug: "nuevo-a",
      name: "Nuevo A",
      status: "pending_review",
      createdBy: world.seed.a.id,
    });
    expect(result.rows).toHaveLength(1);
  });

  it("A no puede insertar un barrio aprobado (42501)", async () => {
    await expectSqlState(
      insertNeighborhood(ctxA(), {
        slug: "aprobado-a",
        name: "Aprobado A",
        status: "approved",
        createdBy: world.seed.a.id,
      }),
      "42501",
    );
    await expectSqlState(
      insertNeighborhood(ctxA(), {
        slug: "aprobado-sin-creador",
        name: "Aprobado sin creador",
        status: "approved",
        createdBy: null,
      }),
      "42501",
    );
  });

  it("A no puede insertar a nombre de B ni sin creador (42501)", async () => {
    await expectSqlState(
      insertNeighborhood(ctxA(), {
        slug: "a-nombre-de-b",
        name: "A nombre de B",
        status: "pending_review",
        createdBy: world.seed.b.id,
      }),
      "42501",
    );
    // Sin creador: lo frena el CHECK `Neighborhood_pending_creator_check` o la politica; en ambos casos no entra.
    await expect(
      insertNeighborhood(ctxA(), {
        slug: "sin-creador",
        name: "Sin creador",
        status: "pending_review",
        createdBy: null,
      }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(42501|23514)$/) });
  });

  it("A no puede insertar un alias (42501)", async () => {
    await expectSqlState(
      insertNeighborhood(ctxA(), {
        slug: "alias-a",
        name: "Alias A",
        status: "pending_review",
        createdBy: world.seed.a.id,
        aliasOf: ids.approved,
      }),
      "42501",
    );
  });

  it("sin contexto, un tenant (o system) no inserta barrios (42501)", async () => {
    for (const ctx of [{}, { role: "system" as const }]) {
      await expectSqlState(
        insertNeighborhood(ctx, {
          slug: "sin-contexto",
          name: "Sin contexto",
          status: "pending_review",
          createdBy: world.seed.a.id,
        }),
        "42501",
      );
    }
  });

  it("A no puede UPDATE ni DELETE sobre barrios (0 filas, nada cambia), ni siquiera los suyos", async () => {
    const before = await world.migrator.query(`SELECT * FROM "Neighborhood" ORDER BY "id"`);
    await inContext(world.appClient, ctxA(), async (client) => {
      for (const id of [ids.pendingA, ids.approved, ids.pendingB]) {
        expect(
          (
            await client.query(`UPDATE "Neighborhood" SET "name" = 'Hackeado' WHERE "id" = $1`, [
              id,
            ])
          ).rowCount,
        ).toBe(0);
        expect(
          (
            await client.query(
              `UPDATE "Neighborhood" SET "reviewStatus" = 'approved' WHERE "id" = $1`,
              [id],
            )
          ).rowCount,
        ).toBe(0);
        expect(
          (await client.query(`DELETE FROM "Neighborhood" WHERE "id" = $1`, [id])).rowCount,
        ).toBe(0);
      }
    });
    const after = await world.migrator.query(`SELECT * FROM "Neighborhood" ORDER BY "id"`);
    expect(after.rows).toEqual(before.rows);
  });

  it("el superadmin inserta aprobados, corrige, fusiona (alias) y borra", async () => {
    await inContext(world.appClient, { role: "superadmin" }, async (client) => {
      const inserted = await client.query<{ id: string; nameNorm: string }>(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus")
         VALUES ($1,'ceibo','Ceibo Ñu','approved') RETURNING "id","nameNorm"`,
        [ids.locality],
      );
      expect(inserted.rows[0]!.nameNorm).toBe("ceibo nu");
      // Fusion: el pendiente de B queda como alias aprobado del barrio destino.
      const merged = await client.query(
        `UPDATE "Neighborhood" SET "aliasOfId" = $1, "reviewStatus" = 'approved' WHERE "id" = $2`,
        [inserted.rows[0]!.id, ids.pendingB],
      );
      expect(merged.rowCount).toBe(1);
      const deleted = await client.query(`DELETE FROM "Neighborhood" WHERE "id" = $1`, [
        ids.pendingA,
      ]);
      expect(deleted.rowCount).toBe(1);
    });
  });
});

describe("ubicaciones y catalogos · solo lectura para los tenants", () => {
  const insertSql: Record<(typeof LOCATION_TABLES)[number], () => [string, unknown[]]> = {
    Country: () => [`INSERT INTO "Country" ("code","name") VALUES ('BR','Brasil')`, []],
    Province: () => [
      `INSERT INTO "Province" ("countryId","externalSource","externalId","slug","name")
       VALUES ($1,'georef','99','otra','Otra')`,
      [ids.country],
    ],
    Department: () => [
      `INSERT INTO "Department" ("provinceId","externalSource","externalId","slug","name")
       VALUES ($1,'georef','99001','otro','Otro')`,
      [ids.province],
    ],
    Locality: () => [
      `INSERT INTO "Locality" ("departmentId","externalSource","externalId","slug","name")
       VALUES ($1,'georef','99001001','otra-loc','Otra loc')`,
      [ids.department],
    ],
    PropertyType: () => [`INSERT INTO "PropertyType" ("slug","name") VALUES ('ph','PH')`, []],
    Amenity: () => [`INSERT INTO "Amenity" ("slug","name") VALUES ('pileta','Pileta')`, []],
    RoomType: () => [`INSERT INTO "RoomType" ("slug","name") VALUES ('cocina','Cocina')`, []],
  };

  it.each(LOCATION_TABLES)("%s · todos los roles leen, sin contexto incluido", async (table) => {
    for (const ctx of [
      null,
      ctxA(),
      ctxB(),
      { role: "system" as const },
      { role: "superadmin" as const },
    ]) {
      await inContext(world.appClient, ctx, async (client) => {
        expect(await countRows(client, table), `${table} ${JSON.stringify(ctx)}`).toBeGreaterThan(
          0,
        );
      });
    }
  });

  it.each(LOCATION_TABLES)(
    "%s · un tenant, system o sin contexto no pueden INSERT (42501)",
    async (table) => {
      const [sql, params] = insertSql[table]();
      for (const ctx of [null, ctxA(), { role: "system" as const }]) {
        await expectSqlState(
          inContext(world.appClient, ctx, (client) => client.query(sql, params)),
          "42501",
        );
      }
    },
  );

  it.each(LOCATION_TABLES)("%s · un tenant no puede UPDATE ni DELETE (0 filas)", async (table) => {
    await inContext(world.appClient, ctxA(), async (client) => {
      expect(
        (await client.query(`UPDATE "${table}" SET "updatedAt" = now() + interval '1 day'`))
          .rowCount,
      ).toBe(0);
      expect((await client.query(`DELETE FROM "${table}"`)).rowCount).toBe(0);
    });
    expect(await countRows(world.migrator, table)).toBeGreaterThan(0);
  });

  it.each(LOCATION_TABLES)("%s · el superadmin inserta y actualiza", async (table) => {
    const [sql, params] = insertSql[table]();
    await inContext(world.appClient, { role: "superadmin" }, async (client) => {
      expect((await client.query(sql, params)).rowCount).toBe(1);
      expect(
        (await client.query(`UPDATE "${table}" SET "updatedAt" = now()`)).rowCount,
      ).toBeGreaterThan(1);
    });
  });

  it("el superadmin borra un catalogo que nadie referencia", async () => {
    await inContext(world.appClient, { role: "superadmin" }, async (client) => {
      const { rowCount } = await client.query(`DELETE FROM "PropertyType" WHERE "id" = $1`, [
        ids.propertyType,
      ]);
      expect(rowCount).toBe(1);
    });
  });

  it("system no escribe catalogos (D20 no se amplia)", async () => {
    await inContext(world.appClient, { role: "system" }, async (client) => {
      expect((await client.query(`UPDATE "PropertyType" SET "name" = 'x'`)).rowCount).toBe(0);
      expect((await client.query(`DELETE FROM "PropertyType"`)).rowCount).toBe(0);
    });
  });
});

describe("modelos Sequelize · dentro y fuera del contexto", () => {
  const where = () => ({ localityId: ids.locality });

  it("fuera de un contexto, NeighborhoodModel solo devuelve aprobados (falla cerrado: nunca pendientes)", async () => {
    const rows = await NeighborhoodModel.findAll({ where: where() });
    expect(rows.map((row) => row.name).sort()).toEqual(["Centro"]);
  });

  it("dentro del contexto de A ve su pendiente; en el de B no; y el superadmin ve todos", async () => {
    const asTenant = async (tenantId: string) =>
      (
        await withTenantContext(world.sequelize, tenantId, (context) =>
          NeighborhoodModel.findAll({ where: where(), transaction: context.transaction }),
        )
      )
        .map((row) => row.name)
        .sort();
    expect(await asTenant(world.seed.a.id)).toEqual(["Centro", "Villa Ñandú"]);
    expect(await asTenant(world.seed.b.id)).toEqual(["Barrio Ceibo", "Centro"]);
    const asAdmin = await withSuperadminContext(world.sequelize, (context) =>
      NeighborhoodModel.findAll({ where: where(), transaction: context.transaction }),
    );
    expect(asAdmin.map((row) => row.name).sort()).toEqual([
      "Barrio Ceibo",
      "Centro",
      "Villa Ñandú",
    ]);
  });

  it("A crea un pendiente con el modelo (nameNorm lo genera la base) y B no lo ve por findByPk", async () => {
    const created = await withTenantContext(world.sequelize, world.seed.a.id, (context) =>
      NeighborhoodModel.create(
        {
          localityId: ids.locality,
          slug: "modelo-a",
          name: "Cañada Ünica",
          reviewStatus: "pending_review",
          createdByTenantId: world.seed.a.id,
        },
        { transaction: context.transaction },
      ),
    );
    try {
      const seenByB = await withTenantContext(world.sequelize, world.seed.b.id, (context) =>
        NeighborhoodModel.findByPk(created.id, { transaction: context.transaction }),
      );
      expect(seenByB).toBeNull();
      const seenByA = await withTenantContext(world.sequelize, world.seed.a.id, (context) =>
        NeighborhoodModel.findByPk(created.id, { transaction: context.transaction }),
      );
      expect(seenByA?.name).toBe("Cañada Ünica");
      expect(seenByA?.nameNorm).toBe("canada unica");
    } finally {
      await world.migrator.query(`DELETE FROM "Neighborhood" WHERE "id" = $1`, [created.id]);
    }
  });

  it("un UPDATE por el modelo desde un tenant no cambia nada (0 filas)", async () => {
    const [affected] = await withTenantContext(world.sequelize, world.seed.a.id, (context) =>
      NeighborhoodModel.update(
        { name: "Otro" },
        { where: { id: ids.pendingA }, transaction: context.transaction },
      ),
    );
    expect(affected).toBe(0);
    const { rows } = await world.migrator.query(
      `SELECT "name" FROM "Neighborhood" WHERE "id" = $1`,
      [ids.pendingA],
    );
    expect(rows).toEqual([{ name: "Villa Ñandú" }]);
  });
});
