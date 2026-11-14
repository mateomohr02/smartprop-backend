import type { Sequelize } from "sequelize";
import { createMigrator } from "../src/db/migrator.js";
import { MIGRATIONS } from "../src/db/migrations/index.js";
import { createSequelize } from "../src/db/sequelize.js";

export const MIGRATION_NAMES: readonly string[] = MIGRATIONS.map((migration) => migration.name);

/**
 * Migraciones aplicadas DESPUES de la 017 (CRM, metricas...). Las pruebas que revierten una migracion vieja con
 * `down({ step })` revierten estas primero: asi no hay que reescribir cada lista cuando llega una migracion nueva.
 */
export const MIGRATIONS_AFTER_017: readonly string[] = MIGRATION_NAMES.slice(
  MIGRATION_NAMES.indexOf("017-tenant-site") + 1,
);

/** Abre una conexion Sequelize contra el Postgres de pruebas (el que llama hace `close()`). */
export function connectSequelize(
  connectionUri: string,
  options: { poolMax?: number; acquireMs?: number } = {},
): Sequelize {
  return createSequelize(connectionUri, { poolMax: options.poolMax ?? 3, ...options });
}

/** Aplica todas las migraciones pendientes. */
export async function migrateUp(sequelize: Sequelize): Promise<string[]> {
  const done = await createMigrator(sequelize).up();
  return done.map((migration) => migration.name);
}

/** Revierte todas las migraciones aplicadas (en orden inverso). */
export async function migrateDownAll(sequelize: Sequelize): Promise<string[]> {
  const done = await createMigrator(sequelize).down({ to: 0 });
  return done.map((migration) => migration.name);
}
