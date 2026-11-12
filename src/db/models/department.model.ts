import type { CatalogSeedSource } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Departamento (microrregion en Brasil) (D9). Tabla global importada de Georef o IBGE: nadie la crea a
 * mano. Solo lectura para las inmobiliarias (RLS). `nameNorm` es una columna generada por la base: no se escribe.
 */
export class DepartmentModel extends Model<
  InferAttributes<DepartmentModel>,
  InferCreationAttributes<DepartmentModel>
> {
  declare id: CreationOptional<string>;
  declare provinceId: string;
  declare externalSource: CatalogSeedSource;
  declare externalId: string;
  declare slug: string;
  declare name: string;
  declare nameNorm: CreationOptional<string>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof DepartmentModel {
    return DepartmentModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        provinceId: { type: DataTypes.UUID, allowNull: false },
        externalSource: { type: DataTypes.TEXT, allowNull: false },
        externalId: { type: DataTypes.TEXT, allowNull: false },
        slug: { type: DataTypes.TEXT, allowNull: false },
        name: { type: DataTypes.TEXT, allowNull: false },
        // Generada por la base: nunca se envia en INSERT/UPDATE.
        nameNorm: { type: DataTypes.TEXT, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Department", modelName: "Department", freezeTableName: true },
    );
  }
}
