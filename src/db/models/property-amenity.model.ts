import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Comodidad de un inmueble (modelo de TENANT). PK compuesta `(propertyId, amenityId)`. El rol `app` solo
 * tiene SELECT, INSERT y DELETE: para cambiar la lista se borra y se inserta (`UpdatePropertySchema` la reemplaza).
 */
export class PropertyAmenityModel extends Model<
  InferAttributes<PropertyAmenityModel>,
  InferCreationAttributes<PropertyAmenityModel>
> {
  declare propertyId: string;
  declare amenityId: string;
  declare tenantId: string;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof PropertyAmenityModel {
    return PropertyAmenityModel.init(
      {
        propertyId: { type: DataTypes.UUID, primaryKey: true },
        amenityId: { type: DataTypes.UUID, primaryKey: true },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "PropertyAmenity",
        modelName: "PropertyAmenity",
        freezeTableName: true,
      },
    );
  }
}
