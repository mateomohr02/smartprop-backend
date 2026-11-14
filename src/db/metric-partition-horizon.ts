import { utcDayKey, type DayKey } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import type { Clock } from "../shared/clock/index.js";
import { METRIC_EVENT_TABLE, METRIC_PARTITION_NAME_REGEX } from "./metric-partitions.js";

/**
 * Horizonte de las particiones de `MetricEvent`: cuantos dias por delante de hoy (UTC) tienen particion. SOLO
 * LECTURA (consulta el catalogo, que cualquier rol puede leer): lo usa el worker con el rol `app`, que no tiene
 * ni debe tener permiso de DDL. `days` es `ultimo dia con particion - hoy` (negativo o 0 si ya no hay).
 */
export interface PartitionHorizon {
  /** Ultimo dia con particion, o `null` si no hay ninguna. */
  lastDay: DayKey | null;
  days: number;
}

const DAY_MS = 86_400_000;

export async function readPartitionHorizon(
  sequelize: Sequelize,
  clock: Clock,
): Promise<PartitionHorizon> {
  const rows = await sequelize.query<{ relname: string }>(
    `SELECT c.relname FROM pg_inherits i
     JOIN pg_class c ON c.oid = i.inhrelid
     JOIN pg_class p ON p.oid = i.inhparent
     WHERE p.relname = $1 AND p.relkind = 'p'`,
    { bind: [METRIC_EVENT_TABLE], type: QueryTypes.SELECT },
  );
  const days = rows
    .map((row) => row.relname)
    .filter((name) => METRIC_PARTITION_NAME_REGEX.test(name))
    .map((name) => `${name.slice(-8, -4)}-${name.slice(-4, -2)}-${name.slice(-2)}`)
    .sort();
  const lastDay = days.at(-1) ?? null;
  if (lastDay === null) return { lastDay, days: Number.NEGATIVE_INFINITY };
  const today = utcDayKey(clock.now());
  return { lastDay, days: Math.round((Date.parse(lastDay) - Date.parse(today)) / DAY_MS) };
}
