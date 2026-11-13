import type { ListingLocale, TranslationStatus } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/** Titulo, descripcion y slug de una publicacion por idioma (modelo de TENANT). Slug unico por tenant + idioma. */
export class ListingTranslationModel extends Model<
  InferAttributes<ListingTranslationModel>,
  InferCreationAttributes<ListingTranslationModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare listingId: string;
  declare locale: ListingLocale;
  declare slug: string;
  declare title: string;
  declare description: CreationOptional<string>;
  declare status: CreationOptional<TranslationStatus>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof ListingTranslationModel {
    return ListingTranslationModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        listingId: { type: DataTypes.UUID, allowNull: false },
        locale: { type: DataTypes.TEXT, allowNull: false },
        slug: { type: DataTypes.TEXT, allowNull: false },
        title: { type: DataTypes.TEXT, allowNull: false },
        description: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "draft" },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "ListingTranslation",
        modelName: "ListingTranslation",
        freezeTableName: true,
      },
    );
  }
}
