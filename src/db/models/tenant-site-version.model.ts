import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Version publicada de la configuracion del sitio (M9-02; modelo de TENANT). Historial permanente e inmutable:
 * el rol `app` solo tiene `INSERT` y `SELECT`. El borrador NO se guarda aca (vive en `TenantSite.draftConfig`).
 * `config` es un `TenantSite` de `packages/shared` guardado tal cual.
 */
export class TenantSiteVersionModel extends Model<
  InferAttributes<TenantSiteVersionModel>,
  InferCreationAttributes<TenantSiteVersionModel>
> {
  declare tenantId: string;
  declare version: number;
  declare status: "published" | "rolled_back";
  declare restoredFromVersion: number | null;
  /** Id del superadmin que publico (sin datos personales; el email no se guarda). */
  declare authorId: string | null;
  declare note: string | null;
  declare config: Record<string, unknown>;
  declare createdAt: CreationOptional<Date>;
  declare publishedAt: Date;

  static initModel(sequelize: Sequelize): typeof TenantSiteVersionModel {
    return TenantSiteVersionModel.init(
      {
        tenantId: { type: DataTypes.UUID, primaryKey: true },
        version: { type: DataTypes.INTEGER, primaryKey: true },
        status: { type: DataTypes.TEXT, allowNull: false },
        restoredFromVersion: { type: DataTypes.INTEGER, allowNull: true },
        authorId: { type: DataTypes.UUID, allowNull: true },
        note: { type: DataTypes.TEXT, allowNull: true },
        config: { type: DataTypes.JSONB, allowNull: false },
        createdAt: DataTypes.DATE,
        publishedAt: { type: DataTypes.DATE, allowNull: false },
      },
      {
        sequelize,
        tableName: "TenantSiteVersion",
        modelName: "TenantSiteVersion",
        freezeTableName: true,
        updatedAt: false,
      },
    );
  }
}
