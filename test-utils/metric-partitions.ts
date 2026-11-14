import type { DayKey } from "@smartprop/shared";
import { metricPartitionDays } from "../src/db/metric-partitions.js";
import { createPgPartitionAdmin } from "../src/worker/jobs/ensure-metric-partitions.js";
import type { TestPostgres } from "./postgres.js";

/**
 * Crea (con la conexion del rol `migrator`, el unico con DDL) las particiones diarias de `MetricEvent` que
 * falten entre `from` y `to` (inclusive). Las pruebas usan un reloj falso en una fecha fija que la migracion
 * 020 (que parte del dia real) no cubre. Idempotente.
 */
export async function ensureTestMetricPartitions(
  pg: Pick<TestPostgres, "migratorUri">,
  from: DayKey,
  to: DayKey,
): Promise<void> {
  const admin = createPgPartitionAdmin(pg.migratorUri);
  const existing = new Set(await admin.existingDays());
  const missing = metricPartitionDays(from, to).filter((day) => !existing.has(day));
  if (missing.length > 0) await admin.createPartitions(missing);
}
