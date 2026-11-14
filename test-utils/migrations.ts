import type { Sequelize } from "sequelize";
import { createMigrator } from "../src/db/migrator.js";
import { MIGRATIONS } from "../src/db/migrations/index.js";
import { createSequelize } from "../src/db/sequelize.js";

export const MIGRATION_NAMES: readonly string[] = MIGRATIONS.map((migration) => migration.name);

/** Abre una conexion Sequelize contra el Postgres de pruebas (el que llama hace `close()`). */
export function connectSequelize(
  connectionUri: string,
  options: { poolMax?: number; acquireMs?: number } = {},
): Sequelize {
  return createSequelize(connectionUri, { poolMax: options.poolMax ?? 3, ...options });
}

/**
 * Migraciones de `name` en adelante, en orden ascendente: lo que `up` reaplica despues de revertir hasta `name`.
 * Las pruebas de `down` lo usan en vez de listar nombres a mano, asi una migracion nueva no las rompe.
 */
export function migrationsFrom(name: string): string[] {
  const index = MIGRATION_NAMES.indexOf(name);
  if (index < 0) throw new Error(`Migracion desconocida: ${name}`);
  return MIGRATION_NAMES.slice(index);
}

/** Lo que revierte `down({ step })` para dejar `name` sin aplicar: de la ultima hasta `name` (descendente). */
export function revertedDownTo(name: string): string[] {
  return migrationsFrom(name).reverse();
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
