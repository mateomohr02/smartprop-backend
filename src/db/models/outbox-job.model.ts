import type { OutboxJobStatus, OutboxJobType } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

export class OutboxJobModel extends Model<
  InferAttributes<OutboxJobModel>,
  InferCreationAttributes<OutboxJobModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string | null;
  declare type: OutboxJobType;
  /** Solo IDs: nunca datos personales (el worker lee los datos al ejecutar). */
  declare payload: CreationOptional<Record<string, unknown>>;
  declare idempotencyKey: string;
  declare status: CreationOptional<OutboxJobStatus>;
  declare attempts: CreationOptional<number>;
  declare nextRunAt: CreationOptional<Date>;
  /** Sin datos personales. */
  declare lastError: CreationOptional<string | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof OutboxJobModel {
    return OutboxJobModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: true },
        type: { type: DataTypes.TEXT, allowNull: false },
        payload: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
        idempotencyKey: { type: DataTypes.TEXT, allowNull: false },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "pending" },
        attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        nextRunAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
        lastError: { type: DataTypes.TEXT, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "OutboxJob", modelName: "OutboxJob", freezeTableName: true },
    );
  }
}
