import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/** Ambientes de un inmueble por tipo y cantidad (modelo de TENANT). Un tipo aparece una vez por inmueble. */
export class PropertyRoomModel extends Model<
  InferAttributes<PropertyRoomModel>,
  InferCreationAttributes<PropertyRoomModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare propertyId: string;
  declare roomTypeId: string;
  declare quantity: number;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof PropertyRoomModel {
    return PropertyRoomModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        propertyId: { type: DataTypes.UUID, allowNull: false },
        roomTypeId: { type: DataTypes.UUID, allowNull: false },
        quantity: { type: DataTypes.INTEGER, allowNull: false },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "PropertyRoom", modelName: "PropertyRoom", freezeTableName: true },
    );
  }
}
