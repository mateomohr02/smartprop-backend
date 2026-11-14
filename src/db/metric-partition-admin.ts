import type { DayKey } from "@smartprop/shared";
import { Client } from "pg";
import {
  METRIC_EVENT_TABLE,
  METRIC_PARTITION_NAME_REGEX,
  metricPartitionName,
  metricPartitionStatements,
} from "./metric-partitions.js";

/**
 * Administrador de las particiones diarias de `MetricEvent`: la unica pieza que ejecuta DDL contra la base
 * (el SQL crudo vive solo en `src/db`). Lo usa el job `metrics-partitions` del worker y las pruebas.
 *
 * Necesita un rol que pueda crear tablas, y el rol `app` NO puede (D18: sin `CREATE`). Por eso abre su PROPIA
 * conexion con la URL que recibe (en produccion, `PARTITION_ADMIN_DATABASE_URL`: el rol dueño), corta, por
 * operacion, y la cierra: no hay un pool con privilegios elevados abierto dentro del worker. Solo ejecuta las
 * sentencias de `metricPartitionStatements`, cuyo nombre y fechas salen de un `DayKey` validado, nunca de un request.
 */
export interface PartitionAdmin {
  /** Dias que ya tienen particion. */
  existingDays(): Promise<DayKey[]>;
  /** Crea (RLS y privilegios incluidos) las particiones de `days`, todas o ninguna. */
  createPartitions(days: readonly DayKey[]): Promise<void>;
}

export function createPgPartitionAdmin(connectionString: string): PartitionAdmin {
  const withClient = async <T>(fn: (client: Client) => Promise<T>): Promise<T> => {
    const client = new Client({ connectionString });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  };
  return {
    existingDays: () =>
      withClient(async (client) => {
        const { rows } = await client.query<{ relname: string }>(
          `SELECT c.relname FROM pg_inherits i
           JOIN pg_class c ON c.oid = i.inhrelid
           JOIN pg_class p ON p.oid = i.inhparent
           WHERE p.relname = $1 AND p.relkind = 'p'`,
          [METRIC_EVENT_TABLE],
        );
        return rows
          .map((row) => row.relname)
          .filter((name) => METRIC_PARTITION_NAME_REGEX.test(name))
          .map((name) => `${name.slice(-8, -4)}-${name.slice(-4, -2)}-${name.slice(-2)}`);
      }),
    createPartitions: (days) =>
      withClient(async (client) => {
        await client.query("BEGIN");
        try {
          for (const day of days) {
            // Un nombre que no calza con el dia pedido seria un bug: se corta antes de ejecutar nada.
            if (!METRIC_PARTITION_NAME_REGEX.test(metricPartitionName(day))) {
              throw new Error("Nombre de particion invalido");
            }
            for (const statement of metricPartitionStatements(day)) await client.query(statement);
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw error;
        }
      }),
  };
}
