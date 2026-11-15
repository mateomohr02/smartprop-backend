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
  /**
   * Descarta las sales vencidas (D3: la sal se descarta a las 24 h): conserva SOLO la de hoy y borra las anteriores.
   * "Hoy" es el MENOR entre `appToday` (el dia UTC segun el reloj de quien llama) y el dia UTC de `now()` de la BASE:
   * el reloj de una replica (o un valor mal calculado) no puede adelantar el borrado de la sal vigente, y una replica
   * atrasada no deja viva una sal de mas de un dia. Devuelve cuantas borro. Es global (sin tenant): la usan la
   * ingesta y el job nocturno.
   */
  deleteExpired(appToday: DayKey): Promise<number>;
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

    async deleteExpired(appToday) {
      const rows = await sequelize.query<{ day: string }>(
        `DELETE FROM "DailySalt"
         WHERE "day" < LEAST($1::date, (now() AT TIME ZONE 'UTC')::date) RETURNING "day"::text AS "day"`,
        { bind: [appToday], type: QueryTypes.SELECT },
      );
      return rows.length;
    },
  };
}
