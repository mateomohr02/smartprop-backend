import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/** Tipo de ambiente (catalogo global). Solo lectura para las inmobiliarias (RLS); lo escribe el superadmin o el seed. */
export class RoomTypeModel extends Model<
  InferAttributes<RoomTypeModel>,
  InferCreationAttributes<RoomTypeModel>
> {
  declare id: CreationOptional<string>;
  declare slug: string;
  declare name: string;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof RoomTypeModel {
    return RoomTypeModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        slug: { type: DataTypes.TEXT, allowNull: false },
        name: { type: DataTypes.TEXT, allowNull: false },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "RoomType", modelName: "RoomType", freezeTableName: true },
    );
  }
}
