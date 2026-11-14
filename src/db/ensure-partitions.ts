import { EnvError, loadMigratorEnv } from "../config/env.js";
import { SystemClock } from "../shared/clock/index.js";
import {
  createPgPartitionAdmin,
  DEFAULT_PARTITION_HORIZON_DAYS,
  ensureMetricPartitions,
} from "./ensure-metric-partitions.js";

/**
 * CLI `db:ensure-partitions`: asegura las particiones diarias de `MetricEvent` (365 dias por delante). Se corre en
 * cada despliegue JUNTO con las migraciones (`pnpm db:deploy` lo hace) y usa MIGRATOR_DATABASE_URL (rol de
 * migraciones): es la unica credencial con DDL, y nunca esta en la API ni en el worker. Idempotente; reintenta
 * cada lote con `lock_timeout` de 2 s y `statement_timeout` de 10 s. Imprime solo conteos.
 */
async function main(): Promise<void> {
  const env = loadMigratorEnv();
  const summary = await ensureMetricPartitions(
    {
      admin: createPgPartitionAdmin(env.MIGRATOR_DATABASE_URL),
      horizonDays: DEFAULT_PARTITION_HORIZON_DAYS,
      onRetry: ({ attempt, days }) => {
        console.warn(`Particiones: reintento ${attempt} de un lote de ${days} dias`);
      },
    },
    new SystemClock(),
  );
  console.warn(
    `Particiones de MetricEvent: ${summary.created.length} creadas, ${summary.existing} ya existian.`,
  );
}

main().catch((error: unknown) => {
  if (error instanceof EnvError) {
    console.error(error.message);
  } else {
    console.error(
      "Fallaron las particiones de MetricEvent:",
      error instanceof Error ? error.message : error,
    );
  }
  process.exit(1);
});
