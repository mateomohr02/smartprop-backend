import type { VisitStatus } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Visita agendada desde un lead (D6, modelo de TENANT). `scheduledAt` es un instante UTC; el panel lo muestra
 * en `Tenant.timezone`. La visita NO cambia sola el estado del lead (solo la transicion del lead lo hace).
 */
export class VisitModel extends Model<
  InferAttributes<VisitModel>,
  InferCreationAttributes<VisitModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare leadId: string;
  declare listingId: CreationOptional<string | null>;
  declare agentId: CreationOptional<string | null>;
  declare status: CreationOptional<VisitStatus>;
  declare scheduledAt: Date;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof VisitModel {
    return VisitModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        leadId: { type: DataTypes.UUID, allowNull: false },
        listingId: { type: DataTypes.UUID, allowNull: true },
        agentId: { type: DataTypes.UUID, allowNull: true },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "scheduled" },
        scheduledAt: { type: DataTypes.DATE, allowNull: false },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Visit", modelName: "Visit", freezeTableName: true },
    );
  }
}
