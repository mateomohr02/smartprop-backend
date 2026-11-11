import { Sequelize } from "sequelize";

export interface CreateSequelizeOptions {
  /** Funcion de log de SQL (por defecto, ninguna: el SQL puede contener datos). */
  logging?: false | ((sql: string) => void);
  /** Tamano maximo del pool. */
  poolMax?: number;
}

/** Crea la conexion Sequelize a PostgreSQL. La URL viene de `Env` (DATABASE_URL / MIGRATOR_DATABASE_URL). */
export function createSequelize(url: string, options: CreateSequelizeOptions = {}): Sequelize {
  return new Sequelize(url, {
    dialect: "postgres",
    logging: options.logging ?? false,
    pool: { max: options.poolMax ?? 10, min: 0, idle: 10_000 },
    // Fechas siempre en UTC (convencion del modelo de datos).
    timezone: "+00:00",
  });
}
