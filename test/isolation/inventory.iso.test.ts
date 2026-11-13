import { afterAll, describe, expect, it } from "vitest";
import { ListingModel, PropertyModel } from "../../src/db/models/index.js";
import { TenantGuardError } from "../../src/db/tenant-guard.js";
import { MODEL_REGISTRY, type ModelRegistration } from "../../src/db/tenant-models.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import {
  diffSnapshots,
  snapshotTenant,
  startIsolationWorld,
} from "../../test-utils/isolation-world.js";

/**
 * INVENTARIO (M3-02) · SEC-10, SEC-11, SEC-12, SEC-13. Dos tenants (A y B) con una propiedad, medio,
 * ambiente, comodidad, publicacion, traduccion e historial cada uno. Las siete tablas son de tenant: sin
 * politica de superadmin ni de system (D20 no les da inventario) y con FK compuestas hacia sus padres.
 */
const world = await startIsolationWorld();
const { seed } = world;

const INVENTORY_TABLES = [
  "Listing",
  "ListingStatusHistory",
  "ListingTranslation",
  "Property",
  "PropertyAmenity",
  "PropertyMedia",
  "PropertyRoom",
] as const;

/** Un INSERT mínimo válido por tabla, para probar cruces de tenant. `$1` es el tenantId que se declara. */
function minimalInsert(
  table: (typeof INVENTORY_TABLES)[number],
  parents: Parents,
): [string, unknown[]] {
  switch (table) {
    case "Property":
      return [
        `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,'Calle 1')`,
        [parents.tenantId, seed.catalog.propertyTypeId],
      ];
    case "PropertyMedia":
      return [
        `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position") VALUES ($1,$2,'image',$3,9)`,
        [
          parents.tenantId,
          parents.propertyId,
          `smartprop/${parents.tenantId}/properties/${parents.propertyId}/nueva`,
        ],
      ];
    case "PropertyRoom":
      return [
        `INSERT INTO "PropertyRoom" ("tenantId","propertyId","roomTypeId","quantity") VALUES ($1,$2,$3,1)`,
        // Otro tipo: el sembrado ya está asignado a la propiedad (único por inmueble y tipo).
        [parents.tenantId, parents.propertyId, parents.otherRoomTypeId],
      ];
    case "PropertyAmenity":
      return [
        `INSERT INTO "PropertyAmenity" ("tenantId","propertyId","amenityId") VALUES ($1,$2,$3)`,
        [
          parents.tenantId,
          parents.propertyId,
          // Otra comodidad: la sembrada ya está asignada a la propiedad.
          parents.otherAmenityId,
        ],
      ];
    case "Listing":
      return [
        `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceCurrency") VALUES ($1,$2,'rent','ARS')`,
        [parents.tenantId, parents.propertyId],
      ];
    case "ListingTranslation":
      return [
        `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title") VALUES ($1,$2,'en','house-new','House')`,
        [parents.tenantId, parents.listingId],
      ];
    case "ListingStatusHistory":
      return [
        `INSERT INTO "ListingStatusHistory" ("tenantId","listingId","fromStatus","toStatus") VALUES ($1,$2,'published','paused')`,
        [parents.tenantId, parents.listingId],
      ];
  }
}

interface Parents {
  tenantId: string;
  propertyId: string;
  listingId: string;
  otherAmenityId: string;
  otherRoomTypeId: string;
}

const A = (): Parents => ({
  tenantId: seed.a.id,
  propertyId: seed.a.propertyId,
  listingId: seed.a.listingId,
  otherAmenityId: otherAmenityId,
  otherRoomTypeId: otherRoomTypeId,
});
const B = (): Parents => ({
  tenantId: seed.b.id,
  propertyId: seed.b.propertyId,
  listingId: seed.b.listingId,
  otherAmenityId: otherAmenityId,
  otherRoomTypeId: otherRoomTypeId,
});

const { rows: amenityRows } = await world.migrator.query<{ id: string }>(
  `INSERT INTO "Amenity" ("slug","name") VALUES ('inv-iso-extra','Extra') RETURNING "id"`,
);
const otherAmenityId = amenityRows[0]!.id;
const { rows: roomTypeRows } = await world.migrator.query<{ id: string }>(
  `INSERT INTO "RoomType" ("slug","name") VALUES ('inv-iso-extra','Extra') RETURNING "id"`,
);
const otherRoomTypeId = roomTypeRows[0]!.id;

/** Ids sembrados de un tenant, por tabla. */
const idsOf = (tenant: "a" | "b"): Record<string, { column: string; value: string }> => ({
  Property: { column: "id", value: seed[tenant].propertyId },
  PropertyMedia: { column: "id", value: seed[tenant].mediaId },
  PropertyRoom: { column: "id", value: seed[tenant].roomId },
  PropertyAmenity: { column: "propertyId", value: seed[tenant].propertyId },
  Listing: { column: "id", value: seed[tenant].listingId },
  ListingTranslation: { column: "id", value: seed[tenant].translationId },
  ListingStatusHistory: { column: "id", value: seed[tenant].historyId },
});

afterAll(async () => {
  await world.stop();
});

describe("inventario · el catálogo de la suite reconoce las siete tablas", () => {
  it("están registradas como tenant-column, sin permisos fuera de tenant, y con la política tenant_isolation forzada", async () => {
    const registry = MODEL_REGISTRY as Record<string, ModelRegistration>;
    for (const table of INVENTORY_TABLES) {
      const entry = registry[table];
      expect(entry?.scope, table).toBe("tenant-column");
      expect(entry?.superadminRead, table).toBeUndefined();
      expect(entry?.nullInsert, table).toBeUndefined();
      expect(entry?.superadminAuditInsert, table).toBeUndefined();
      expect(entry?.superadminSelf, table).toBeUndefined();

      const { rows } = await world.migrator.query<{ rls: boolean; force: boolean }>(
        `SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class WHERE relname = $1 AND relkind = 'r'`,
        [table],
      );
      expect(rows[0], table).toEqual({ rls: true, force: true });

      const { rows: policies } = await world.migrator.query<{
        policyname: string;
        cmd: string;
        qual: string | null;
        with_check: string | null;
      }>(
        `SELECT policyname, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = $1`,
        [table],
      );
      // Exactamente una política: la de tenant plano. Ninguna de superadmin ni de system.
      expect(
        policies.map((p) => [p.policyname, p.cmd]),
        table,
      ).toEqual([["tenant_isolation", "ALL"]]);
      for (const expr of [policies[0]?.qual, policies[0]?.with_check]) {
        expect(expr, table).toContain("app.tenant_id");
        expect(expr, table).toContain("app.role");
        expect(expr, table).toContain("NULLIF");
        expect(expr, table).not.toMatch(/superadmin|system/);
      }
    }
  });

  it("los privilegios del rol app son los mínimos: la historia es append-only y las comodidades no se actualizan", async () => {
    const privilegesOf = async (table: string): Promise<string[]> => {
      const out: string[] = [];
      for (const privilege of [
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "TRUNCATE",
        "REFERENCES",
        "TRIGGER",
      ]) {
        const { rows } = await world.migrator.query<{ ok: boolean }>(
          `SELECT has_table_privilege('app', format('%I', $1::text), $2) AS ok`,
          [table, privilege],
        );
        if (rows[0]!.ok) out.push(privilege);
      }
      return out;
    };
    expect(await privilegesOf("ListingStatusHistory")).toEqual(["SELECT", "INSERT"]);
    expect(await privilegesOf("PropertyAmenity")).toEqual(["SELECT", "INSERT", "DELETE"]);
    for (const table of [
      "Property",
      "PropertyMedia",
      "PropertyRoom",
      "Listing",
      "ListingTranslation",
    ]) {
      expect(await privilegesOf(table), table).toEqual(["SELECT", "INSERT", "UPDATE", "DELETE"]);
    }
  });

  it("SEC-13 · la migración no agrega funciones SECURITY DEFINER (el trigger de estados corre con los derechos de quien escribe)", async () => {
    const names = [
      "listing_enforce_transition",
      "listing_forbid_delete_after_draft",
      "property_validate_neighborhood",
      "property_media_alt_valid",
    ];
    const { rows } = await world.migrator.query<{ proname: string; prosecdef: boolean }>(
      `SELECT proname, prosecdef FROM pg_proc WHERE proname = ANY($1) ORDER BY proname`,
      [names],
    );
    expect(rows.map((row) => row.proname)).toEqual([...names].sort());
    expect(rows.every((row) => !row.prosecdef)).toBe(true);
  });
});

describe("inventario · A y B ven solo lo suyo (SEC-10 y aislamiento por tenant)", () => {
  it("las siete tablas tienen filas sembradas para A y para B", async () => {
    for (const table of INVENTORY_TABLES) {
      for (const tenantId of [seed.a.id, seed.b.id]) {
        expect(
          await countRows(world.migrator, table, `"tenantId" = '${tenantId}'`),
          table,
        ).toBeGreaterThan(0);
      }
    }
  });

  it("SEC-10 · sin app.tenant_id, las siete tablas devuelven 0 filas", async () => {
    for (const table of INVENTORY_TABLES) {
      expect(await countRows(world.appClient, table), table).toBe(0);
      await inContext(world.appClient, null, async (c) => {
        expect(await countRows(c, table), `${table} en transaccion sin contexto`).toBe(0);
      });
    }
  });

  it("B no ve las filas de A ni por listado ni por id, y A no ve las de B (0 filas)", async () => {
    for (const [mine, other] of [
      ["a", "b"],
      ["b", "a"],
    ] as const) {
      await inContext(world.appClient, { tenantId: seed[mine].id }, async (c) => {
        const theirs = idsOf(other);
        const own = idsOf(mine);
        for (const table of INVENTORY_TABLES) {
          expect(
            await countRows(c, table, `"tenantId" = '${seed[other].id}'`),
            `${table} listado`,
          ).toBe(0);
          expect(
            await countRows(c, table, `"${theirs[table]!.column}" = '${theirs[table]!.value}'`),
            `${table} por id`,
          ).toBe(0);
          // Lo propio sí está, y es todo lo que se ve.
          expect(
            await countRows(c, table, `"${own[table]!.column}" = '${own[table]!.value}'`),
            `${table} propio`,
          ).toBe(1);
          expect(await countRows(c, table), `${table} total`).toBe(
            await countRows(c, table, `"tenantId" = '${seed[mine].id}'`),
          );
        }
      });
    }
  });

  it("el mismo slug existe en A y en B: la búsqueda por (idioma, slug) devuelve solo la traducción del propio tenant", async () => {
    expect(seed.a.translationSlug).toBe(seed.b.translationSlug);
    for (const tenant of ["a", "b"] as const) {
      await inContext(world.appClient, { tenantId: seed[tenant].id }, async (c) => {
        const { rows } = await c.query<{ id: string; tenantId: string }>(
          `SELECT "id","tenantId" FROM "ListingTranslation" WHERE "locale" = 'es' AND "slug" = $1`,
          [seed[tenant].translationSlug],
        );
        expect(rows).toEqual([{ id: seed[tenant].translationId, tenantId: seed[tenant].id }]);
      });
    }
  });

  it("B no puede insertar filas con el tenantId de A en ninguna de las siete tablas (42501)", async () => {
    for (const table of INVENTORY_TABLES) {
      const [sql, params] = minimalInsert(table, A());
      await inContext(world.appClient, { tenantId: seed.b.id }, (c) =>
        expectSqlState(c.query(sql, params), "42501"),
      );
    }
  });

  it("control: cada INSERT mínimo es válido en el tenant propio (la prueba anterior falla por RLS, no por el INSERT)", async () => {
    for (const table of INVENTORY_TABLES) {
      const [sql, params] = minimalInsert(table, A());
      await inContext(world.appClient, { tenantId: seed.a.id }, async (c) => {
        expect((await c.query(sql, params)).rowCount, table).toBe(1);
      });
    }
  });

  it("la FK compuesta impide que una fila de B apunte a un padre de A, aun declarando el tenantId propio (23503)", async () => {
    const cross: Parents = { ...B(), propertyId: seed.a.propertyId, listingId: seed.a.listingId };
    for (const table of [
      "PropertyMedia",
      "PropertyRoom",
      "PropertyAmenity",
      "Listing",
      "ListingTranslation",
      "ListingStatusHistory",
    ] as const) {
      const [sql, params] = minimalInsert(table, cross);
      // Con rol migrator (sin RLS) la FK compuesta es la única defensa: debe frenar igual.
      await world.migrator.query("BEGIN");
      try {
        await expectSqlState(world.migrator.query(sql, params), "23503");
      } finally {
        await world.migrator.query("ROLLBACK");
      }
      // Con el rol app, el INSERT del tenant B contra un padre invisible también falla por FK.
      await inContext(world.appClient, { tenantId: seed.b.id }, (c) =>
        expectSqlState(c.query(sql, params), "23503"),
      );
    }
  });

  it("B no modifica ni borra filas de A (0 filas afectadas) y A queda intacto", async () => {
    const before = await snapshotTenant(world.migrator, seed.a.id);
    await inContext(world.appClient, { tenantId: seed.b.id }, async (c) => {
      const a = idsOf("a");
      for (const table of INVENTORY_TABLES) {
        if (table === "ListingStatusHistory") continue; // sin UPDATE ni DELETE para app (se prueba aparte)
        const column = a[table]!.column;
        const value = a[table]!.value;
        if (table !== "PropertyAmenity") {
          const updated = await c.query(
            `UPDATE "${table}" SET "updatedAt" = now() WHERE "${column}" = $1`,
            [value],
          );
          expect(updated.rowCount, `${table} UPDATE`).toBe(0);
        }
        const deleted = await c.query(`DELETE FROM "${table}" WHERE "${column}" = $1`, [value]);
        expect(deleted.rowCount, `${table} DELETE`).toBe(0);
      }
      // El cambio de estado de una publicación ajena tampoco la alcanza.
      const moved = await c.query(`UPDATE "Listing" SET "status" = 'paused' WHERE "id" = $1`, [
        seed.a.listingId,
      ]);
      expect(moved.rowCount).toBe(0);
    });
    expect(diffSnapshots(before, await snapshotTenant(world.migrator, seed.a.id))).toEqual([]);
  });

  it("ListingStatusHistory: ni el propio tenant puede UPDATE ni DELETE (append-only, 42501)", async () => {
    await inContext(world.appClient, { tenantId: seed.a.id }, (c) =>
      expectSqlState(
        c.query(`UPDATE "ListingStatusHistory" SET "toStatus" = 'closed' WHERE "id" = $1`, [
          seed.a.historyId,
        ]),
        "42501",
      ),
    );
    await inContext(world.appClient, { tenantId: seed.a.id }, (c) =>
      expectSqlState(c.query(`DELETE FROM "ListingStatusHistory"`), "42501"),
    );
  });

  it("el trigger de estados y las FK compuestas siguen valiendo bajo RLS: A no reabre una cerrada", async () => {
    await inContext(world.appClient, { tenantId: seed.a.id }, async (c) => {
      await c.query(
        `UPDATE "Listing" SET "status" = 'closed', "closedReason" = 'sold' WHERE "id" = $1`,
        [seed.a.listingId],
      );
      await expect(
        c.query(
          `UPDATE "Listing" SET "status" = 'published', "closedReason" = NULL WHERE "id" = $1`,
          [seed.a.listingId],
        ),
      ).rejects.toMatchObject({ code: "23514", constraint: "Listing_closed_is_final_check" });
    });
  });
});

describe("inventario · superadmin y system no acceden (SEC-11, SEC-12)", () => {
  const contexts = [
    { name: "superadmin", ctx: { role: "superadmin" as const } },
    { name: "superadmin con su userId", ctx: { role: "superadmin" as const, userId: "" } },
    {
      name: "superadmin con contexto de auditoría",
      ctx: { role: "superadmin" as const, auditTenantId: "" },
    },
    { name: "superadmin con app.tenant_id", ctx: { role: "superadmin" as const, tenantId: "" } },
    { name: "system", ctx: { role: "system" as const } },
    { name: "system con app.tenant_id", ctx: { role: "system" as const, tenantId: "" } },
  ];

  it("obtienen 0 filas en las siete tablas, aunque A y B tengan datos", async () => {
    for (const { name, ctx } of contexts) {
      const resolved = {
        ...ctx,
        ...("userId" in ctx ? { userId: seed.superadminId } : {}),
        ...("auditTenantId" in ctx ? { auditTenantId: seed.a.id } : {}),
        ...("tenantId" in ctx ? { tenantId: seed.a.id } : {}),
      };
      await inContext(world.appClient, resolved, async (c) => {
        for (const table of INVENTORY_TABLES) {
          expect(await countRows(c, table), `${table} visible para ${name}`).toBe(0);
        }
      });
    }
  });

  it("no pueden insertar, actualizar ni borrar inventario de un tenant (42501 o 0 filas)", async () => {
    for (const role of ["superadmin", "system"] as const) {
      for (const table of INVENTORY_TABLES) {
        const [sql, params] = minimalInsert(table, A());
        await inContext(world.appClient, { role, tenantId: seed.a.id }, (c) =>
          expectSqlState(c.query(sql, params), "42501"),
        );
      }
      await inContext(world.appClient, { role }, async (c) => {
        expect((await c.query(`UPDATE "Listing" SET "isFeatured" = true`)).rowCount, role).toBe(0);
        expect((await c.query(`DELETE FROM "Property"`)).rowCount, role).toBe(0);
      });
    }
  });
});

describe("inventario · el guard del ORM protege los modelos", () => {
  it("el guard exige tenantId en el where y A solo recupera lo suyo", async () => {
    await withTenantContext(world.sequelize, seed.a.id, async () => {
      await expect(PropertyModel.findAll({})).rejects.toBeInstanceOf(TenantGuardError);
      await expect(ListingModel.findAll({ where: { tenantId: seed.b.id } })).rejects.toBeInstanceOf(
        TenantGuardError,
      );
      const own = await ListingModel.findAll({ where: { tenantId: seed.a.id } });
      expect(own.map((row) => row.id)).toEqual([seed.a.listingId]);
      expect(own[0]?.priceAmount).toBe(14_500_000);
    });
  });
});
