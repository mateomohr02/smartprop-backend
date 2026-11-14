import type { LeadActivityType } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Linea de tiempo de un lead (D6, modelo de TENANT). APPEND-ONLY: el rol `app` solo tiene SELECT e INSERT.
 * `body` puede traer datos personales escritos por el visitante o el agente; `data` es tecnico y NUNCA los
 * lleva. `userId` es nulo si el autor es el visitante o el sistema. Sin `updatedAt`.
 */
export class LeadActivityModel extends Model<
  InferAttributes<LeadActivityModel>,
  InferCreationAttributes<LeadActivityModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare leadId: string;
  declare type: LeadActivityType;
  declare body: CreationOptional<string | null>;
  declare data: CreationOptional<Record<string, unknown> | null>;
  declare userId: CreationOptional<string | null>;
  declare createdAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof LeadActivityModel {
    return LeadActivityModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        leadId: { type: DataTypes.UUID, allowNull: false },
        type: { type: DataTypes.TEXT, allowNull: false },
        body: { type: DataTypes.TEXT, allowNull: true },
        data: { type: DataTypes.JSONB, allowNull: true },
        userId: { type: DataTypes.UUID, allowNull: true },
        createdAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "LeadActivity",
        modelName: "LeadActivity",
        freezeTableName: true,
        updatedAt: false,
      },
    );
  }
}
