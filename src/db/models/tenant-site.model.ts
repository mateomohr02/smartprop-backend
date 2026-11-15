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
 * El superadmin la escribe desde el editor (M9-02, D1.7); el contexto de tenant solo la lee (el sitio publico).
 */
export class TenantSiteModel extends Model<
  InferAttributes<TenantSiteModel>,
  InferCreationAttributes<TenantSiteModel>
> {
  declare tenantId: string;
  declare draftConfig: CreationOptional<Record<string, unknown> | null>;
  /** Nulo mientras `publishedVersion` es 0 (nunca se publico). */
  declare publishedConfig: CreationOptional<Record<string, unknown> | null>;
  declare publishedVersion: CreationOptional<number>;
  declare publishedAt: CreationOptional<Date | null>;
  /** Borrador (M9-02): cuando y quien lo guardo (id del superadmin) y sobre que version publicada se edito. */
  declare draftUpdatedAt: CreationOptional<Date | null>;
  declare draftUpdatedBy: CreationOptional<string | null>;
  declare draftBasedOnVersion: CreationOptional<number | null>;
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
        draftUpdatedAt: { type: DataTypes.DATE, allowNull: true },
        draftUpdatedBy: { type: DataTypes.UUID, allowNull: true },
        draftBasedOnVersion: { type: DataTypes.INTEGER, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "TenantSite", modelName: "TenantSite", freezeTableName: true },
    );
  }
}
