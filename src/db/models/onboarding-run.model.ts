import type { OnboardingRunStatus } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Corrida de `onboard` de un tenant (M9-02). La escribe el script de platform (rol `migrator`); la API la lee y
 * solo la actualiza para reintentar pasos fallidos. `steps` y `smoke` son JSON validados con los schemas de
 * `packages/shared` al leer. Sin datos del dueno (SEC-15).
 */
export class OnboardingRunModel extends Model<
  InferAttributes<OnboardingRunModel>,
  InferCreationAttributes<OnboardingRunModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare status: CreationOptional<OnboardingRunStatus>;
  declare steps: CreationOptional<Record<string, unknown>>;
  declare smoke: CreationOptional<Record<string, unknown> | null>;
  declare runs: CreationOptional<number>;
  declare startedAt: CreationOptional<Date>;
  declare finishedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof OnboardingRunModel {
    return OnboardingRunModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "pending" },
        steps: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
        smoke: { type: DataTypes.JSONB, allowNull: true },
        runs: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
        startedAt: DataTypes.DATE,
        finishedAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "OnboardingRun", modelName: "OnboardingRun", freezeTableName: true },
    );
  }
}
