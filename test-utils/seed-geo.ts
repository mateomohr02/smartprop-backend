import type { TestPostgres } from "./postgres.js";
import { connectSequelize } from "./migrations.js";
import {
  type SeedGeoOptions,
  type SeedGeoResult,
  seedGeo as seedGeoCatalogs,
} from "../src/db/seeds/seed-geo.js";

/**
 * Siembra el catalogo de ubicaciones (snapshot versionado) y los catalogos planos en el Postgres de
 * pruebas. Reutilizable por otras pruebas de integracion y por el seed del E2E: recibe el Postgres de
 * `startPostgres()` (usa su rol `migrator`) o directamente la URI del `migrator`. Idempotente.
 *
 * Nunca llama a Georef ni a IBGE: lee solo `src/db/seeds/data/geo-snapshot.v1.json`.
 */
export async function seedGeo(
  db: TestPostgres | string,
  options: SeedGeoOptions = {},
): Promise<SeedGeoResult> {
  const migratorUri = typeof db === "string" ? db : db.migratorUri;
  const sequelize = connectSequelize(migratorUri);
  try {
    return await seedGeoCatalogs(sequelize, options);
  } finally {
    await sequelize.close();
  }
}
