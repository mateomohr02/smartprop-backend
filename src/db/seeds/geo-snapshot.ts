import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CATALOG_SEED_SOURCES, COUNTRY_CODES, SEED_SOURCE_BY_COUNTRY } from "@smartprop/shared";
import { z } from "zod";

/** Version del formato del snapshot que entiende este seed. */
export const GEO_SNAPSHOT_VERSION = 1;

/** Ruta del snapshot versionado dentro del repo (lo genera `scripts/snapshots/build-geo-snapshot.mjs`). */
export const DEFAULT_GEO_SNAPSHOT_PATH = fileURLToPath(
  new URL("./data/geo-snapshot.v1.json", import.meta.url),
);

const ExternalId = z.string().min(1);
const Name = z.string().refine((value) => value.trim() !== "", "el nombre no puede estar vacio");

const LocalitySchema = z.object({
  externalId: ExternalId,
  name: Name,
  /** Categoria de la fuente (Georef); informativa, no se guarda. */
  category: z.string().optional(),
});

const DepartmentSchema = z.object({
  externalId: ExternalId,
  name: Name,
  localities: z.array(LocalitySchema),
});

const ProvinceSchema = z.object({
  externalId: ExternalId,
  name: Name,
  departments: z.array(DepartmentSchema),
});

const CountrySchema = z.object({
  code: z.enum(COUNTRY_CODES),
  name: Name,
  source: z.enum(CATALOG_SEED_SOURCES),
  provinces: z.array(ProvinceSchema),
});

const CountsSchema = z.object({
  provinces: z.number().int().nonnegative(),
  departments: z.number().int().nonnegative(),
  localities: z.number().int().nonnegative(),
});

export const GeoSnapshotSchema = z.object({
  version: z.literal(GEO_SNAPSHOT_VERSION),
  generatedAt: z.iso.datetime(),
  sources: z.partialRecord(
    z.enum(CATALOG_SEED_SOURCES),
    z.object({ baseUrl: z.string().min(1), retrievedAt: z.iso.datetime() }),
  ),
  counts: z.record(z.string(), CountsSchema),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  countries: z.array(CountrySchema).min(1),
});

export type GeoSnapshot = z.infer<typeof GeoSnapshotSchema>;
export type GeoSnapshotCountry = GeoSnapshot["countries"][number];
export type GeoSnapshotProvince = GeoSnapshotCountry["provinces"][number];

export class GeoSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeoSnapshotError";
  }
}

/** Hash del contenido (`countries`), igual al que escribe el script generador. */
export function hashGeoCountries(countries: unknown): string {
  return createHash("sha256").update(JSON.stringify(countries)).digest("hex");
}

/** Cuenta provincias, departamentos y localidades de cada pais del snapshot. */
export function countGeoSnapshot(
  countries: readonly GeoSnapshotCountry[],
): Record<string, { provinces: number; departments: number; localities: number }> {
  return Object.fromEntries(
    countries.map((country) => {
      const departments = country.provinces.flatMap((province) => province.departments);
      return [
        country.code,
        {
          provinces: country.provinces.length,
          departments: departments.length,
          localities: departments.reduce((sum, d) => sum + d.localities.length, 0),
        },
      ];
    }),
  );
}

/**
 * Valida un snapshot ya leido: forma (Zod), hash del contenido, conteos declarados, fuente de cada
 * pais (`SEED_SOURCE_BY_COUNTRY`) e `externalId` unicos por nivel. Lanza `GeoSnapshotError` si algo falla:
 * un snapshot alterado o truncado no se siembra.
 */
export function parseGeoSnapshot(raw: unknown): GeoSnapshot {
  const parsed = GeoSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GeoSnapshotError(`snapshot invalido: ${parsed.error.issues[0]?.message ?? "forma"}`);
  }
  const snapshot = parsed.data;
  // El hash se calcula sobre el JSON leido (no sobre la salida de Zod, que reordena claves).
  const countries = (raw as { countries: unknown }).countries;
  if (hashGeoCountries(countries) !== snapshot.sha256) {
    throw new GeoSnapshotError("el hash del snapshot no coincide con su contenido");
  }
  const counted = countGeoSnapshot(snapshot.countries);
  const codes = Object.keys(counted);
  const sameCounts =
    codes.length === Object.keys(snapshot.counts).length &&
    codes.every((code) => {
      const actual = counted[code];
      const declared = snapshot.counts[code];
      return (
        declared !== undefined &&
        actual !== undefined &&
        declared.provinces === actual.provinces &&
        declared.departments === actual.departments &&
        declared.localities === actual.localities
      );
    });
  if (!sameCounts) {
    throw new GeoSnapshotError("los conteos declarados no coinciden con el contenido");
  }

  const seen = new Set<string>();
  const unique = (level: string, source: string, externalId: string): void => {
    const key = `${level}|${source}|${externalId}`;
    if (seen.has(key)) throw new GeoSnapshotError(`externalId repetido (${level}): ${externalId}`);
    seen.add(key);
  };
  for (const country of snapshot.countries) {
    if (country.source !== SEED_SOURCE_BY_COUNTRY[country.code]) {
      throw new GeoSnapshotError(`el pais ${country.code} no puede venir de ${country.source}`);
    }
    for (const province of country.provinces) {
      unique("province", country.source, province.externalId);
      for (const department of province.departments) {
        unique("department", country.source, department.externalId);
        for (const locality of department.localities) {
          unique("locality", country.source, locality.externalId);
        }
      }
    }
  }
  return snapshot;
}

/** Lee y valida el snapshot versionado (por defecto el del repo). */
export function loadGeoSnapshot(path: string = DEFAULT_GEO_SNAPSHOT_PATH): GeoSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new GeoSnapshotError(`no se pudo leer el snapshot en ${path}`);
  }
  return parseGeoSnapshot(raw);
}
