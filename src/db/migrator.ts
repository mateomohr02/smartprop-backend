import type { Sequelize } from "sequelize";
import { SequelizeStorage, Umzug } from "umzug";
import { MIGRATIONS } from "./migrations/index.js";
import type { SqlRunner } from "./sql.js";

/**
 * Migrador (umzug) sobre el registro de `migrations/`. Cada migracion corre en su propia transaccion
 * (el DDL de Postgres es transaccional). Se ejecuta con el rol `migrator` (M1-03); nunca con `app`.
 */
export function createMigrator(
  sequelize: Sequelize,
  logger: Pick<Console, "info" | "warn" | "error" | "debug"> | undefined = undefined,
) {
  const inTransaction = (step: (run: SqlRunner) => Promise<void>) => async (): Promise<void> => {
    await sequelize.transaction(async (transaction) => {
      await step((sql) => sequelize.query(sql, { transaction, raw: true }));
    });
  };

  return new Umzug({
    migrations: MIGRATIONS.map((migration) => ({
      name: migration.name,
      up: inTransaction((run) => migration.up(run)),
      down: inTransaction((run) => migration.down(run)),
    })),
    context: sequelize,
    storage: new SequelizeStorage({ sequelize }),
    logger,
  });
}

export type Migrator = ReturnType<typeof createMigrator>;
