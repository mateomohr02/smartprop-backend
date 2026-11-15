import type { FeatureKey, TenantFeatureConfig, TenantFeatureSource } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Add-on o feature a medida de un tenant (M8-02, D1.1; modelo de TENANT). PK `(tenantId, featureKey)`. El rol `app` solo
 * lee esta tabla: la escritura es del superadmin (M9). Una fila `enabled = true` suma la feature a las del plan; una
 * `enabled = false` NO la quita (D24).
 */
export class TenantFeatureModel extends Model<
  InferAttributes<TenantFeatureModel>,
  InferCreationAttributes<TenantFeatureModel>
> {
  declare tenantId: string;
  declare featureKey: FeatureKey;
  declare enabled: CreationOptional<boolean>;
  declare source: TenantFeatureSource;
  declare config: CreationOptional<TenantFeatureConfig>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof TenantFeatureModel {
    return TenantFeatureModel.init(
      {
        tenantId: { type: DataTypes.UUID, primaryKey: true },
        featureKey: { type: DataTypes.TEXT, primaryKey: true },
        enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        source: { type: DataTypes.TEXT, allowNull: false },
        config: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "TenantFeature",
        modelName: "TenantFeature",
        freezeTableName: true,
      },
    );
  }
}
