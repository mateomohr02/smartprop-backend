import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Configuracion del sitio de un tenant (M4-02; modelo de TENANT). La PK es `tenantId`. Los JSON son un
 * `TenantSite` de `packages/shared` guardado tal cual: la API los valida con `TenantSiteSchema` al leerlos.
 * El rol `app` solo lee esta tabla (la escritura es del superadmin, M9); el modelo existe para el guard.
 */
export class TenantSiteModel extends Model<
  InferAttributes<TenantSiteModel>,
  InferCreationAttributes<TenantSiteModel>
> {
  declare tenantId: string;
  declare draftConfig: CreationOptional<unknown>;
  /** Nulo mientras `publishedVersion` es 0 (nunca se publico). */
  declare publishedConfig: CreationOptional<unknown>;
  declare publishedVersion: CreationOptional<number>;
  declare publishedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof TenantSiteModel {
    return TenantSiteModel.init(
      {
        tenantId: { type: DataTypes.UUID, primaryKey: true },
        draftConfig: { type: DataTypes.JSONB, allowNull: true },
        publishedConfig: { type: DataTypes.JSONB, allowNull: true },
        publishedVersion: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        publishedAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "TenantSite", modelName: "TenantSite", freezeTableName: true },
    );
  }
}
