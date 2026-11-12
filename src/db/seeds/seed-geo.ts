import { type Sequelize, QueryTypes, type Transaction } from "sequelize";
import { CATALOG_DEFAULTS, type CatalogDefault } from "./data/catalog-defaults.js";
import { type GeoSnapshot, type GeoSnapshotProvince, loadGeoSnapshot } from "./geo-snapshot.js";
import { SlugAllocator } from "./slug.js";

/**
 * Seed idempotente de ubicaciones y catalogos globales (D9 y su ampliacion del 2026-11-12, D16).
 *
 * - Corre como `migrator` (`MIGRATOR_DATABASE_URL`): las tablas de catalogo solo admiten escritura del
 *   superadmin por RLS, y el rol `app` nunca las siembra.
 * - UPSERT por clave externa (`externalSource`, `externalId`): re-ejecutar no duplica filas ni cambia sus
 *   `id`, `slug` ni las referencias que ya apuntan a ellas; solo actualiza el nombre (y el padre si la
 *   fuente reubico la unidad). No crea ni toca barrios: los proponen las inmobiliarias y sus aprobaciones
 *   y alias sobreviven al seed (ningun DELETE aqui).
 * - Una transaccion por provincia (con sus departamentos y localidades en lotes) y otra por catalogo:
 *   una falla a mitad no deja una provincia a medias.
 * - No usa ningun servicio externo: lee solo el snapshot versionado del repo.
 */

export interface LevelStats {
  inserted: number;
  updated: number;
  unchanged: number;
}

export interface SeedGeoResult {
  countries: LevelStats;
  provinces: LevelStats;
  departments: LevelStats;
  localities: LevelStats;
  catalogs: Record<"PropertyType" | "Amenity" | "RoomType", LevelStats>;
}

export interface SeedGeoOptions {
  /** Snapshot ya cargado (por defecto el del repo). */
  snapshot?: GeoSnapshot;
  /** Filas por sentencia (por defecto 1000). */
  batchSize?: number;
  /** Salta los catalogos planos (tipos, amenities, ambientes). */
  skipCatalogs?: boolean;
  /** Progreso legible; por defecto silencioso. */
  log?: (message: string) => void;
}

const DEFAULT_BATCH_SIZE = 1000;
/** Roles que NUNCA siembran: tienen que fallar de forma clara aunque RLS tambien los frene. */
const FORBIDDEN_ROLES = new Set(["app", "readonly"]);

const emptyStats = (): LevelStats => ({ inserted: 0, updated: 0, unchanged: 0 });

function add(into: LevelStats, from: LevelStats): void {
  into.inserted += from.inserted;
  into.updated += from.updated;
  into.unchanged += from.unchanged;
}

interface UpsertRow {
  /** `id` del padre (pais, provincia o departamento). */
  parentId: string;
  externalId: string;
  name: string;
}

type LocationTable = "Province" | "Department" | "Locality";

const PARENT_COLUMN: Record<LocationTable, string> = {
  Province: "countryId",
  Department: "provinceId",
  Locality: "departmentId",
};

interface ExistingRow {
  externalId: string;
  slug: string;
  parentId: string;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function assertSeedRole(sequelize: Sequelize): Promise<void> {
  const [row] = await sequelize.query<{ role: string }>("SELECT current_user AS role", {
    type: QueryTypes.SELECT,
  });
  if (!row || FORBIDDEN_ROLES.has(row.role)) {
    throw new Error(
      `El seed debe correr como migrator (MIGRATOR_DATABASE_URL), no como ${row?.role ?? "?"}`,
    );
  }
}

/**
 * UPSERT de un nivel de la jerarquia. Devuelve cuantas filas se insertaron, se actualizaron o no
 * cambiaron, y el `id` de cada `externalId` (para resolver los hijos).
 */
async function upsertLevel(
  transaction: Transaction,
  sequelize: Sequelize,
  table: LocationTable,
  source: string,
  rows: readonly UpsertRow[],
  batchSize: number,
): Promise<{ stats: LevelStats; ids: Map<string, string> }> {
  const stats = emptyStats();
  const ids = new Map<string, string>();
  if (rows.length === 0) return { stats, ids };
  const parentColumn = PARENT_COLUMN[table];

  // Filas existentes: las de los padres involucrados (slugs ocupados) y las que ya tienen la clave externa.
  const existingRows = await sequelize.query<ExistingRow>(
    `SELECT "externalId", "slug", "${parentColumn}" AS "parentId" FROM "${table}"
      WHERE "${parentColumn}" = ANY($1::uuid[])
         OR ("externalSource" = $2 AND "externalId" = ANY($3::text[]))`,
    {
      bind: [[...new Set(rows.map((r) => r.parentId))], source, rows.map((r) => r.externalId)],
      type: QueryTypes.SELECT,
      transaction,
    },
  );
  const existingByExternalId = new Map(existingRows.map((r) => [r.externalId, r]));
  const takenByParent = new Map<string, string[]>();
  for (const row of existingRows) {
    const list = takenByParent.get(row.parentId) ?? [];
    list.push(row.slug);
    takenByParent.set(row.parentId, list);
  }
  const allocators = new Map<string, SlugAllocator>();
  const allocatorFor = (parentId: string): SlugAllocator => {
    let allocator = allocators.get(parentId);
    if (!allocator) {
      allocator = new SlugAllocator(takenByParent.get(parentId) ?? []);
      allocators.set(parentId, allocator);
    }
    return allocator;
  };

  // Orden por externalId: la asignacion de slugs de las filas nuevas no depende del orden de la fuente.
  const ordered = [...rows].sort((a, b) =>
    a.externalId.length === b.externalId.length
      ? a.externalId.localeCompare(b.externalId)
      : a.externalId.length - b.externalId.length,
  );
  const prepared = ordered.map((row) => {
    const existing = existingByExternalId.get(row.externalId);
    // Un slug existente no cambia (es parte de la URL) salvo que la fila cambie de padre.
    const slug =
      existing && existing.parentId === row.parentId
        ? existing.slug
        : allocatorFor(row.parentId).allocate(row.name, row.externalId);
    return { ...row, slug };
  });

  for (const batch of chunk(prepared, batchSize)) {
    const result = await sequelize.query<{ externalId: string; inserted: boolean }>(
      `INSERT INTO "${table}" ("${parentColumn}", "externalSource", "externalId", "slug", "name")
       SELECT parent, $1, ext, slug, name
         FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[]) AS t(parent, ext, slug, name)
       ON CONFLICT ("externalSource", "externalId") DO UPDATE
         SET "name" = EXCLUDED."name",
             "slug" = CASE WHEN "${table}"."${parentColumn}" = EXCLUDED."${parentColumn}"
                           THEN "${table}"."slug" ELSE EXCLUDED."slug" END,
             "${parentColumn}" = EXCLUDED."${parentColumn}",
             "updatedAt" = now()
         WHERE ("${table}"."name", "${table}"."${parentColumn}")
               IS DISTINCT FROM (EXCLUDED."name", EXCLUDED."${parentColumn}")
       RETURNING "externalId", (xmax = 0) AS inserted`,
      {
        bind: [
          source,
          batch.map((r) => r.parentId),
          batch.map((r) => r.externalId),
          batch.map((r) => r.slug),
          batch.map((r) => r.name),
        ],
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    for (const row of result) {
      if (row.inserted) stats.inserted += 1;
      else stats.updated += 1;
    }
    stats.unchanged += batch.length - result.length;
  }

  const resolved = await sequelize.query<{ id: string; externalId: string }>(
    `SELECT "id", "externalId" FROM "${table}"
      WHERE "externalSource" = $1 AND "externalId" = ANY($2::text[])`,
    { bind: [source, rows.map((r) => r.externalId)], type: QueryTypes.SELECT, transaction },
  );
  for (const row of resolved) ids.set(row.externalId, row.id);
  return { stats, ids };
}

async function upsertCountry(
  sequelize: Sequelize,
  code: string,
  name: string,
): Promise<{ id: string; change: "inserted" | "updated" | "unchanged" }> {
  return sequelize.transaction(async (transaction) => {
    const changed = await sequelize.query<{ inserted: boolean }>(
      `INSERT INTO "Country" ("code", "name") VALUES ($1, $2)
       ON CONFLICT ("code") DO UPDATE SET "name" = EXCLUDED."name", "updatedAt" = now()
         WHERE "Country"."name" IS DISTINCT FROM EXCLUDED."name"
       RETURNING (xmax = 0) AS inserted`,
      { bind: [code, name], type: QueryTypes.SELECT, transaction },
    );
    const [row] = await sequelize.query<{ id: string }>(
      `SELECT "id" FROM "Country" WHERE "code" = $1`,
      { bind: [code], type: QueryTypes.SELECT, transaction },
    );
    if (!row) throw new Error(`no se pudo resolver el pais ${code}`);
    const first = changed[0];
    return { id: row.id, change: first ? (first.inserted ? "inserted" : "updated") : "unchanged" };
  });
}

async function seedProvince(
  sequelize: Sequelize,
  source: string,
  countryId: string,
  province: GeoSnapshotProvince,
  batchSize: number,
): Promise<{ provinces: LevelStats; departments: LevelStats; localities: LevelStats }> {
  return sequelize.transaction(async (transaction) => {
    const provinceLevel = await upsertLevel(
      transaction,
      sequelize,
      "Province",
      source,
      [{ parentId: countryId, externalId: province.externalId, name: province.name }],
      batchSize,
    );
    const provinceId = provinceLevel.ids.get(province.externalId);
    if (!provinceId) throw new Error(`no se pudo resolver la provincia ${province.externalId}`);

    const departmentLevel = await upsertLevel(
      transaction,
      sequelize,
      "Department",
      source,
      province.departments.map((d) => ({
        parentId: provinceId,
        externalId: d.externalId,
        name: d.name,
      })),
      batchSize,
    );

    const localityRows: UpsertRow[] = province.departments.flatMap((department) => {
      const departmentId = departmentLevel.ids.get(department.externalId);
      if (!departmentId) {
        throw new Error(`no se pudo resolver el departamento ${department.externalId}`);
      }
      return department.localities.map((l) => ({
        parentId: departmentId,
        externalId: l.externalId,
        name: l.name,
      }));
    });
    const localityLevel = await upsertLevel(
      transaction,
      sequelize,
      "Locality",
      source,
      localityRows,
      batchSize,
    );
    return {
      provinces: provinceLevel.stats,
      departments: departmentLevel.stats,
      localities: localityLevel.stats,
    };
  });
}

/** UPSERT por `slug` de un catalogo plano. No borra filas que ya no esten en la lista. */
async function seedFlatCatalog(
  sequelize: Sequelize,
  table: "PropertyType" | "Amenity" | "RoomType",
  items: readonly CatalogDefault[],
): Promise<LevelStats> {
  const stats = emptyStats();
  await sequelize.transaction(async (transaction) => {
    const result = await sequelize.query<{ inserted: boolean }>(
      `INSERT INTO "${table}" ("slug", "name")
       SELECT slug, name FROM unnest($1::text[], $2::text[]) AS t(slug, name)
       ON CONFLICT ("slug") DO UPDATE SET "name" = EXCLUDED."name", "updatedAt" = now()
         WHERE "${table}"."name" IS DISTINCT FROM EXCLUDED."name"
       RETURNING (xmax = 0) AS inserted`,
      {
        bind: [items.map((i) => i.slug), items.map((i) => i.name)],
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    for (const row of result) {
      if (row.inserted) stats.inserted += 1;
      else stats.updated += 1;
    }
    stats.unchanged = items.length - result.length;
  });
  return stats;
}

/** Siembra tipos de inmueble, amenities y tipos de ambiente iniciales. */
export async function seedCatalogDefaults(
  sequelize: Sequelize,
): Promise<SeedGeoResult["catalogs"]> {
  await assertSeedRole(sequelize);
  return {
    PropertyType: await seedFlatCatalog(sequelize, "PropertyType", CATALOG_DEFAULTS.PropertyType),
    Amenity: await seedFlatCatalog(sequelize, "Amenity", CATALOG_DEFAULTS.Amenity),
    RoomType: await seedFlatCatalog(sequelize, "RoomType", CATALOG_DEFAULTS.RoomType),
  };
}

/**
 * Siembra paises, provincias, departamentos y localidades del snapshot y, salvo `skipCatalogs`, los
 * catalogos planos. `sequelize` debe estar conectado como `migrator`.
 */
export async function seedGeo(
  sequelize: Sequelize,
  options: SeedGeoOptions = {},
): Promise<SeedGeoResult> {
  await assertSeedRole(sequelize);
  const snapshot = options.snapshot ?? loadGeoSnapshot();
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE);
  const log = options.log ?? (() => undefined);

  const result: SeedGeoResult = {
    countries: emptyStats(),
    provinces: emptyStats(),
    departments: emptyStats(),
    localities: emptyStats(),
    catalogs: {
      PropertyType: emptyStats(),
      Amenity: emptyStats(),
      RoomType: emptyStats(),
    },
  };

  for (const country of snapshot.countries) {
    const upserted = await upsertCountry(sequelize, country.code, country.name);
    result.countries[upserted.change] += 1;
    for (const province of country.provinces) {
      const stats = await seedProvince(sequelize, country.source, upserted.id, province, batchSize);
      add(result.provinces, stats.provinces);
      add(result.departments, stats.departments);
      add(result.localities, stats.localities);
      log(
        `${country.code} ${province.name}: ${String(stats.localities.inserted)} localidades nuevas`,
      );
    }
  }

  if (!options.skipCatalogs) result.catalogs = await seedCatalogDefaults(sequelize);
  return result;
}
