import type { ListingLocale, TiptapDoc, TranslationStatus } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Contenido de una nota en un idioma (modelo de TENANT). PK compuesta `(postId, locale)`. El slug es unico por
 * tenant + idioma y no cambia una vez publicada la nota. `contentJson` es `jsonb` y guarda SOLO la salida
 * normalizada de `parseTiptapDocument`: la entrada de un request nunca se persiste. El rol `app` no borra traducciones.
 */
export class PostTranslationModel extends Model<
  InferAttributes<PostTranslationModel>,
  InferCreationAttributes<PostTranslationModel>
> {
  declare postId: string;
  declare tenantId: string;
  declare locale: ListingLocale;
  declare slug: string;
  declare title: string;
  declare excerpt: CreationOptional<string>;
  declare metaTitle: CreationOptional<string | null>;
  declare metaDescription: CreationOptional<string | null>;
  declare coverAlt: CreationOptional<string | null>;
  declare contentJson: TiptapDoc;
  declare status: CreationOptional<TranslationStatus>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof PostTranslationModel {
    return PostTranslationModel.init(
      {
        postId: { type: DataTypes.UUID, primaryKey: true },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        locale: { type: DataTypes.TEXT, primaryKey: true },
        slug: { type: DataTypes.TEXT, allowNull: false },
        title: { type: DataTypes.TEXT, allowNull: false },
        excerpt: { type: DataTypes.TEXT, allowNull: false, defaultValue: "" },
        metaTitle: { type: DataTypes.TEXT, allowNull: true },
        metaDescription: { type: DataTypes.TEXT, allowNull: true },
        coverAlt: { type: DataTypes.TEXT, allowNull: true },
        contentJson: { type: DataTypes.JSONB, allowNull: false },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "draft" },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "PostTranslation",
        modelName: "PostTranslation",
        freezeTableName: true,
      },
    );
  }
}
