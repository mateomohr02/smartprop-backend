import { QueryTypes, type Sequelize } from "sequelize";

/**
 * Acceso a `LoginRateLimit` (tabla global de infraestructura, sin RLS: solo hashes). Escribe fuera de
 * la transaccion del request a proposito: un login fallido termina en rollback y no debe borrar su
 * propio intento.
 */
export interface RateLimitRepository {
  /**
   * UPSERT atomico del contador de la ventana. `cap` acota el valor guardado (`limit + 1`): un atacante
   * no infla el entero. Devuelve el valor resultante.
   */
  incrementAttempts(input: {
    keyHash: string;
    windowStart: Date;
    now: Date;
    cap: number;
  }): Promise<number>;
  /**
   * D21.2 · UPSERT atomico del contador de la ventana ACTUAL y, en la MISMA sentencia, lectura del contador
   * de la ventana ANTERIOR (la fila `previousWindowStart`; 0 si no existe). Con esos dos numeros se arma
   * el contador ponderado de dos ventanas. La ventana anterior ya no se incrementa, asi que leerla en la
   * misma sentencia no abre ninguna carrera relevante.
   */
  incrementWindow(input: {
    keyHash: string;
    windowStart: Date;
    previousWindowStart: Date;
    now: Date;
    cap: number;
  }): Promise<{ current: number; previous: number }>;
  deleteByKeyHash(keyHash: string): Promise<void>;
  deleteWindowsBefore(cutoff: Date): Promise<number>;
}

/**
 * Marca de los contadores SIN ventana (`windowStart` fijo en el epoch): solo se reinician con `deleteByKeyHash`
 * y la limpieza de ventanas vencidas no los toca.
 */
export const PERSISTENT_WINDOW_START = new Date(0);

function affectedRows(meta: unknown): number {
  if (typeof meta === "number") return meta;
  return (meta as { rowCount?: number } | undefined)?.rowCount ?? 0;
}

export function createRateLimitRepository(sequelize: Sequelize): RateLimitRepository {
  return {
    async incrementAttempts({ keyHash, windowStart, now, cap }) {
      const rows = await sequelize.query<{ attempts: number }>(
        `INSERT INTO "LoginRateLimit" ("keyHash","windowStart","attempts","createdAt","updatedAt")
         VALUES ($1, $2, 1, $3, $3)
         ON CONFLICT ("keyHash","windowStart")
         DO UPDATE SET "attempts" = LEAST("LoginRateLimit"."attempts" + 1, $4::int), "updatedAt" = $3
         RETURNING "attempts"`,
        { bind: [keyHash, windowStart, now, cap], type: QueryTypes.SELECT },
      );
      return Number(rows[0]?.attempts ?? 1);
    },

    async incrementWindow({ keyHash, windowStart, previousWindowStart, now, cap }) {
      const rows = await sequelize.query<{ current: number; previous: number }>(
        `WITH prev AS (
           SELECT "attempts" FROM "LoginRateLimit"
           WHERE "keyHash" = $1 AND "windowStart" = $5
         ), upsert AS (
           INSERT INTO "LoginRateLimit" ("keyHash","windowStart","attempts","createdAt","updatedAt")
           VALUES ($1, $2, 1, $3, $3)
           ON CONFLICT ("keyHash","windowStart")
           DO UPDATE SET "attempts" = LEAST("LoginRateLimit"."attempts" + 1, $4::int), "updatedAt" = $3
           RETURNING "attempts"
         )
         SELECT (SELECT "attempts" FROM upsert) AS "current",
                COALESCE((SELECT "attempts" FROM prev), 0) AS "previous"`,
        { bind: [keyHash, windowStart, now, cap, previousWindowStart], type: QueryTypes.SELECT },
      );
      return { current: Number(rows[0]?.current ?? 1), previous: Number(rows[0]?.previous ?? 0) };
    },

    async deleteByKeyHash(keyHash) {
      await sequelize.query(`DELETE FROM "LoginRateLimit" WHERE "keyHash" = $1`, {
        bind: [keyHash],
      });
    },

    async deleteWindowsBefore(cutoff) {
      const [, meta] = await sequelize.query(
        `DELETE FROM "LoginRateLimit" WHERE "windowStart" < $1 AND "windowStart" <> $2`,
        { bind: [cutoff, PERSISTENT_WINDOW_START] },
      );
      return affectedRows(meta);
    },
  };
}
