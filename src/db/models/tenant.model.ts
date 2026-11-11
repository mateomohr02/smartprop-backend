import type { TenantStatus } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

export class TenantModel extends Model<
  InferAttributes<TenantModel>,
  InferCreationAttributes<TenantModel>
> {
  declare id: CreationOptional<string>;
  declare slug: string;
  declare timezone: string;
  declare status: CreationOptional<TenantStatus>;
  declare domain: string | null;
  declare siteUrl: string | null;
  declare legalName: string | null;
  declare cuit: string | null;
  declare brokerLicense: string | null;
  declare revalidateSecretEnc: string | null;
  declare siteApiKeyEnc: string | null;
  declare vercelProjectId: string | null;
  declare wave: string | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof TenantModel {
    return TenantModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        slug: { type: DataTypes.TEXT, allowNull: false },
        timezone: { type: DataTypes.TEXT, allowNull: false },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "provisioning" },
        domain: { type: DataTypes.TEXT, allowNull: true },
        siteUrl: { type: DataTypes.TEXT, allowNull: true },
        legalName: { type: DataTypes.TEXT, allowNull: true },
        cuit: { type: DataTypes.TEXT, allowNull: true },
        brokerLicense: { type: DataTypes.TEXT, allowNull: true },
        revalidateSecretEnc: { type: DataTypes.TEXT, allowNull: true },
        siteApiKeyEnc: { type: DataTypes.TEXT, allowNull: true },
        vercelProjectId: { type: DataTypes.TEXT, allowNull: true },
        wave: { type: DataTypes.TEXT, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Tenant", modelName: "Tenant", freezeTableName: true },
    );
  }
}
