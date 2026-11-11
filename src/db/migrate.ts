import { EnvError, loadMigratorEnv } from "../config/env.js";
import { createMigrator } from "./migrator.js";
import { createSequelize } from "./sequelize.js";

/**
 * CLI de migraciones. Uso: `tsx src/db/migrate.ts up | down [--all]`.
 * Usa MIGRATOR_DATABASE_URL (rol `migrator`), nunca la URL de la aplicacion.
 */
async function main(): Promise<void> {
  const [command, flag] = process.argv.slice(2);
  if (command !== "up" && command !== "down") {
    console.error("Uso: migrate.ts up | down [--all]");
    process.exit(2);
  }

  const env = loadMigratorEnv();
  const sequelize = createSequelize(env.MIGRATOR_DATABASE_URL, { poolMax: 2 });
  const migrator = createMigrator(sequelize, console);
  try {
    if (command === "up") {
      const done = await migrator.up();
      console.warn(`Migraciones aplicadas: ${done.length}`);
    } else {
      const done = await migrator.down(flag === "--all" ? { to: 0 } : undefined);
      console.warn(`Migraciones revertidas: ${done.length}`);
    }
  } finally {
    await sequelize.close();
  }
}

main().catch((error: unknown) => {
  if (error instanceof EnvError) {
    console.error(error.message);
  } else {
    console.error("Fallo la migracion:", error instanceof Error ? error.message : error);
  }
  process.exit(1);
});
