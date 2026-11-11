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
  deleteByKeyHash(keyHash: string): Promise<void>;
  deleteWindowsBefore(cutoff: Date): Promise<number>;
}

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

    async deleteByKeyHash(keyHash) {
      await sequelize.query(`DELETE FROM "LoginRateLimit" WHERE "keyHash" = $1`, {
        bind: [keyHash],
      });
    },

    async deleteWindowsBefore(cutoff) {
      const [, meta] = await sequelize.query(
        `DELETE FROM "LoginRateLimit" WHERE "windowStart" < $1`,
        { bind: [cutoff] },
      );
      return affectedRows(meta);
    },
  };
}
