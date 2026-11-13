import { Sequelize } from "sequelize";

export interface CreateSequelizeOptions {
  /** Funcion de log de SQL (por defecto, ninguna: el SQL puede contener datos). */
  logging?: false | ((sql: string) => void);
  /** Tamano maximo del pool. */
  poolMax?: number;
  /**
   * Espera maxima (ms) para obtener una conexion del pool antes de fallar. Corta: con el pool agotado es
   * mejor fallar rapido (y que el cliente reintente) que dejar el request colgado el valor por defecto de
   * Sequelize (60 s).
   */
  acquireMs?: number;
}

/** Tamano de pool por defecto (por proceso). Ver `DB_POOL_MAX` en `.env.example` para el presupuesto de conexiones. */
export const DEFAULT_POOL_MAX = 20;
/** Espera por defecto para obtener una conexion (ms). */
export const DEFAULT_POOL_ACQUIRE_MS = 5_000;

/** Crea la conexion Sequelize a PostgreSQL. La URL viene de `Env` (DATABASE_URL / MIGRATOR_DATABASE_URL). */
export function createSequelize(url: string, options: CreateSequelizeOptions = {}): Sequelize {
  return new Sequelize(url, {
    dialect: "postgres",
    logging: options.logging ?? false,
    pool: {
      max: options.poolMax ?? DEFAULT_POOL_MAX,
      min: 0,
      idle: 10_000,
      acquire: options.acquireMs ?? DEFAULT_POOL_ACQUIRE_MS,
    },
    // Fechas siempre en UTC (convencion del modelo de datos).
    timezone: "+00:00",
  });
}
