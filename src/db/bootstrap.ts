import { Client } from "pg";
import { EnvError, loadBootstrapEnv } from "../config/env.js";
import { bootstrapRoles, installRequiredExtensions } from "./roles.js";

/**
 * CLI de bootstrap de roles y extensiones (`unaccent`, `pg_trgm`). Uso: `tsx src/db/bootstrap.ts`.
 * Corre con un SUPERUSUARIO (BOOTSTRAP_DATABASE_URL) una vez por base, antes de `db:migrate`.
 * Las claves de los roles vienen del entorno; nunca del repo.
 */
async function main(): Promise<void> {
  const env = loadBootstrapEnv();
  const client = new Client({ connectionString: env.BOOTSTRAP_DATABASE_URL });
  await client.connect();
  try {
    await bootstrapRoles(
      client,
      {
        migrator: env.MIGRATOR_DB_PASSWORD,
        app: env.APP_DB_PASSWORD,
        readonly: env.READONLY_DB_PASSWORD,
      },
      {
        idleInTransactionTimeoutMs: env.APP_IDLE_IN_TX_TIMEOUT_MS,
        statementTimeoutMs: env.APP_STATEMENT_TIMEOUT_MS,
      },
    );
    await installRequiredExtensions(client);
    console.warn(
      "Roles migrator, app y readonly listos; extensiones unaccent y pg_trgm instaladas.",
    );
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  if (error instanceof EnvError) {
    console.error(error.message);
  } else {
    console.error("Fallo el bootstrap de roles:", error instanceof Error ? error.message : error);
  }
  process.exit(1);
});
