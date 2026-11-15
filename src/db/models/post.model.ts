import type { PostStatus } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Nota del blog (modelo de TENANT; docs/modelo-datos.md E03). El contenido por idioma vive en `PostTranslation`.
 * `publishedAt` es la PRIMERA publicacion y no cambia nunca (trigger de la migracion 024). `authorId` queda en `NULL`
 * si el usuario se elimina; el sitio publico nunca lo expone.
 */
export class PostModel extends Model<
  InferAttributes<PostModel>,
  InferCreationAttributes<PostModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare authorId: string | null;
  declare status: CreationOptional<PostStatus>;
  declare coverCloudinaryId: CreationOptional<string | null>;
  declare publishedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof PostModel {
    return PostModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        authorId: { type: DataTypes.UUID, allowNull: true },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "draft" },
        coverCloudinaryId: { type: DataTypes.TEXT, allowNull: true },
        publishedAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "Post",
        modelName: "Post",
        freezeTableName: true,
      },
    );
  }
}
