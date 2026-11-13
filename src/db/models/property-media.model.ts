import type { AltByLocale, MediaType } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Foto, video o plano de un inmueble (modelo de TENANT). `position` es unico por inmueble (DEFERRABLE:
 * para reordenar con varias sentencias, `SET CONSTRAINTS "PropertyMedia_property_position_key" DEFERRED`
 * en la transaccion; un solo UPDATE no lo necesita). La portada es la primera imagen por orden.
 */
export class PropertyMediaModel extends Model<
  InferAttributes<PropertyMediaModel>,
  InferCreationAttributes<PropertyMediaModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare propertyId: string;
  declare type: MediaType;
  declare cloudinaryId: string;
  declare position: number;
  declare altByLocale: CreationOptional<AltByLocale>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof PropertyMediaModel {
    return PropertyMediaModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        propertyId: { type: DataTypes.UUID, allowNull: false },
        type: { type: DataTypes.TEXT, allowNull: false },
        cloudinaryId: { type: DataTypes.TEXT, allowNull: false },
        position: { type: DataTypes.INTEGER, allowNull: false },
        altByLocale: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "PropertyMedia",
        modelName: "PropertyMedia",
        freezeTableName: true,
      },
    );
  }
}
