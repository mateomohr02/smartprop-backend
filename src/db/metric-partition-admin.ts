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
 * (el SQL crudo vive solo en `src/db`). Lo usa el comando `db:ensure-partitions` (rol de migraciones, en cada
 * despliegue) y las pruebas. El worker y la API NUNCA lo usan: no llevan credencial de DDL.
 *
 * Abre su PROPIA conexion con la URL que recibe, por operacion, y la cierra. Cada lote corre en una transaccion
 * con `SET LOCAL lock_timeout` y `SET LOCAL statement_timeout`: si el candado del padre no se consigue en 2 s (la
 * ingesta tiene la tabla ocupada) o una sentencia tarda mas de 10 s, el lote falla entero (rollback) y el que
 * llama reintenta; nunca se queda esperando un candado que frene los INSERT de la ingesta. Solo ejecuta las
 * sentencias de `metricPartitionStatements`, cuyo nombre y fechas salen de un `DayKey` validado.
 */
export interface PartitionAdmin {
  /** Dias que ya tienen particion. */
  existingDays(): Promise<DayKey[]>;
  /** Crea (RLS y privilegios incluidos) las particiones de `days`, todas o ninguna. */
  createPartitions(days: readonly DayKey[]): Promise<void>;
}

/** Tiempos de la transaccion de DDL (ver arriba). */
export const PARTITION_LOCK_TIMEOUT = "2s";
export const PARTITION_STATEMENT_TIMEOUT = "10s";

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
          await client.query(`SET LOCAL lock_timeout = '${PARTITION_LOCK_TIMEOUT}'`);
          await client.query(`SET LOCAL statement_timeout = '${PARTITION_STATEMENT_TIMEOUT}'`);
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
