import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/** `jti` ya canjeados de la vista previa del sitio (un solo uso). Solo ids y fechas: sin datos personales. */
export class SitePreviewUseModel extends Model<
  InferAttributes<SitePreviewUseModel>,
  InferCreationAttributes<SitePreviewUseModel>
> {
  declare tenantId: string;
  declare jti: string;
  declare usedAt: CreationOptional<Date>;
  declare expiresAt: Date;

  static initModel(sequelize: Sequelize): typeof SitePreviewUseModel {
    return SitePreviewUseModel.init(
      {
        tenantId: { type: DataTypes.UUID, primaryKey: true },
        jti: { type: DataTypes.UUID, primaryKey: true },
        usedAt: DataTypes.DATE,
        expiresAt: { type: DataTypes.DATE, allowNull: false },
      },
      {
        sequelize,
        tableName: "SitePreviewUse",
        modelName: "SitePreviewUse",
        freezeTableName: true,
        createdAt: false,
        updatedAt: false,
      },
    );
  }
}
