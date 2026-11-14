import type { MetricRejectionReason } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Contador de eventos descartados por la ingesta (D3, L05): una fila por tenant, dia UTC y motivo. Sin datos
 * del visitante. Modelo de TENANT (guard del ORM + RLS). El incremento se hace con `UPSERT` en el repositorio.
 */
export class MetricRejectionModel extends Model<
  InferAttributes<MetricRejectionModel>,
  InferCreationAttributes<MetricRejectionModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare day: string;
  declare reason: MetricRejectionReason;
  declare layer: number | null;
  declare count: number;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof MetricRejectionModel {
    return MetricRejectionModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        day: { type: DataTypes.DATEONLY, allowNull: false },
        reason: { type: DataTypes.TEXT, allowNull: false },
        layer: { type: DataTypes.SMALLINT, allowNull: true },
        count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "MetricRejection",
        modelName: "MetricRejection",
        freezeTableName: true,
      },
    );
  }
}
