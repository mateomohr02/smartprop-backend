import type { BlockReason, TenantStatus } from "@smartprop/shared";
import type { EmailDomainStatus } from "../../integrations/email/domain-status.js";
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
  /** Por que el panel esta bloqueado (M9-02): `admin_action` si lo decidio el superadmin. */
  declare statusReason: CreationOptional<BlockReason | null>;
  declare domain: string | null;
  declare siteUrl: string | null;
  declare legalName: string | null;
  declare cuit: string | null;
  declare brokerLicense: string | null;
  declare revalidateSecretEnc: string | null;
  declare siteApiKeyEnc: string | null;
  declare vercelProjectId: string | null;
  declare wave: string | null;
  /** Remitente de los emails de leads en el dominio del tenant (M5-03). Solo lo escribe el superadmin. */
  declare emailFromAddress: CreationOptional<string | null>;
  declare emailFromName: CreationOptional<string | null>;
  declare emailReplyTo: CreationOptional<string | null>;
  declare emailDomainStatus: CreationOptional<EmailDomainStatus>;
  /** D45: marca de bonificada. Solo la escribe el superadmin (el trigger `tenant_protect_columns` la protege). */
  declare complimentaryReason: CreationOptional<string | null>;
  declare complimentarySince: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof TenantModel {
    return TenantModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        slug: { type: DataTypes.TEXT, allowNull: false },
        timezone: { type: DataTypes.TEXT, allowNull: false },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "provisioning" },
        statusReason: { type: DataTypes.TEXT, allowNull: true },
        domain: { type: DataTypes.TEXT, allowNull: true },
        siteUrl: { type: DataTypes.TEXT, allowNull: true },
        legalName: { type: DataTypes.TEXT, allowNull: true },
        cuit: { type: DataTypes.TEXT, allowNull: true },
        brokerLicense: { type: DataTypes.TEXT, allowNull: true },
        revalidateSecretEnc: { type: DataTypes.TEXT, allowNull: true },
        siteApiKeyEnc: { type: DataTypes.TEXT, allowNull: true },
        vercelProjectId: { type: DataTypes.TEXT, allowNull: true },
        wave: { type: DataTypes.TEXT, allowNull: true },
        emailFromAddress: { type: DataTypes.TEXT, allowNull: true },
        emailFromName: { type: DataTypes.TEXT, allowNull: true },
        emailReplyTo: { type: DataTypes.TEXT, allowNull: true },
        emailDomainStatus: { type: DataTypes.TEXT, allowNull: false, defaultValue: "unverified" },
        complimentaryReason: { type: DataTypes.TEXT, allowNull: true },
        complimentarySince: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Tenant", modelName: "Tenant", freezeTableName: true },
    );
  }
}
