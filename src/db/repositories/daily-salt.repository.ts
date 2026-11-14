import type { DayKey } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";

/**
 * Acceso a `DailySalt` (tabla global de infraestructura, sin RLS ni datos personales). Escribe FUERA de la
 * transaccion del request a proposito (cada sentencia se confirma sola): si el pedido termina en rollback (un
 * 422, un error), la sal que otro pedido ya leyo no puede desaparecer. Recibe una conexion propia (la del rate
 * limit), asi que no compite con el pool de las transacciones de tenant.
 */
export interface DailySaltRepository {
  /**
   * Devuelve la sal del dia, creandola con `candidate` si no existe. `INSERT ... ON CONFLICT DO NOTHING` y despues
   * `SELECT`: con varias replicas gana una sola sal por dia y todas leen la misma.
   */
  getOrCreate(day: DayKey, candidate: string): Promise<string>;
  /** Borra las sales de los dias ANTERIORES a `keepFrom` (queda `keepFrom` y lo posterior). Devuelve cuantas. */
  deleteBefore(keepFrom: DayKey): Promise<number>;
}

export function createDailySaltRepository(sequelize: Sequelize): DailySaltRepository {
  return {
    async getOrCreate(day, candidate) {
      await sequelize.query(
        `INSERT INTO "DailySalt" ("day", "salt") VALUES ($1::date, $2) ON CONFLICT ("day") DO NOTHING`,
        { bind: [day, candidate], type: QueryTypes.INSERT },
      );
      const rows = await sequelize.query<{ salt: string }>(
        `SELECT "salt" FROM "DailySalt" WHERE "day" = $1::date`,
        { bind: [day], type: QueryTypes.SELECT },
      );
      const salt = rows[0]?.salt;
      if (!salt) throw new Error("No se pudo leer la sal diaria");
      return salt;
    },

    async deleteBefore(keepFrom) {
      const rows = await sequelize.query<{ day: string }>(
        `DELETE FROM "DailySalt" WHERE "day" < $1::date RETURNING "day"::text AS "day"`,
        { bind: [keepFrom], type: QueryTypes.SELECT },
      );
      return rows.length;
    },
  };
}
