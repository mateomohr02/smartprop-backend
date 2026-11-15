import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Publicacion mencionada por una nota (modelo de TENANT). PK compuesta `(postId, listingId)`. El rol `app` solo tiene
 * SELECT, INSERT y DELETE: la lista de menciones se reemplaza borrando e insertando.
 */
export class PostListingModel extends Model<
  InferAttributes<PostListingModel>,
  InferCreationAttributes<PostListingModel>
> {
  declare postId: string;
  declare listingId: string;
  declare tenantId: string;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof PostListingModel {
    return PostListingModel.init(
      {
        postId: { type: DataTypes.UUID, primaryKey: true },
        listingId: { type: DataTypes.UUID, primaryKey: true },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "PostListing",
        modelName: "PostListing",
        freezeTableName: true,
      },
    );
  }
}
