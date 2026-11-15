import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Sesion de la vista previa del sitio (M9-02). Guarda SOLO el hash SHA-256 del id de sesion (nunca el id) y el borrador ya
 * proyectado (`PublicSitePreviewDto`). Modelo de tenant: el guard exige `tenantId` en toda consulta.
 */
export class SitePreviewSessionModel extends Model<
  InferAttributes<SitePreviewSessionModel>,
  InferCreationAttributes<SitePreviewSessionModel>
> {
  declare tenantId: string;
  declare sessionHash: string;
  declare draft: Record<string, unknown>;
  declare createdAt: CreationOptional<Date>;
  declare expiresAt: Date;

  static initModel(sequelize: Sequelize): typeof SitePreviewSessionModel {
    return SitePreviewSessionModel.init(
      {
        tenantId: { type: DataTypes.UUID, primaryKey: true },
        sessionHash: { type: DataTypes.TEXT, primaryKey: true },
        draft: { type: DataTypes.JSONB, allowNull: false },
        createdAt: DataTypes.DATE,
        expiresAt: { type: DataTypes.DATE, allowNull: false },
      },
      {
        sequelize,
        tableName: "SitePreviewSession",
        modelName: "SitePreviewSession",
        freezeTableName: true,
        updatedAt: false,
      },
    );
  }
}
