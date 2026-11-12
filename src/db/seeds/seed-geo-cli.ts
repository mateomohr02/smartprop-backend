import { EnvError, loadMigratorEnv } from "../../config/env.js";
import { createSequelize } from "../sequelize.js";
import { GeoSnapshotError } from "./geo-snapshot.js";
import { seedGeo } from "./seed-geo.js";

/**
 * CLI del seed de ubicaciones y catalogos. Uso: `pnpm --filter @smartprop/api run db:seed:geo`.
 * Usa MIGRATOR_DATABASE_URL (rol `migrator`), nunca la URL de la aplicacion. Idempotente.
 */
async function main(): Promise<void> {
  const env = loadMigratorEnv();
  const sequelize = createSequelize(env.MIGRATOR_DATABASE_URL, { poolMax: 2 });
  try {
    const result = await seedGeo(sequelize, {
      log: (message) => {
        console.warn(message);
      },
    });
    console.warn(JSON.stringify(result));
  } finally {
    await sequelize.close();
  }
}

main().catch((error: unknown) => {
  if (error instanceof EnvError || error instanceof GeoSnapshotError) {
    console.error(error.message);
  } else {
    console.error("Fallo el seed:", error instanceof Error ? error.message : error);
  }
  process.exit(1);
});
