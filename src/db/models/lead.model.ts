import type {
  LeadLostReason,
  LeadSource,
  LeadStatus,
  ListingLocale,
  MetricPageType,
  TrafficChannel,
  TrafficPlatform,
} from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Oportunidad de un contacto (D6, L04; modelo de TENANT). La base impone el dominio (CHECK desde los enums de
 * `@smartprop/shared`) y UN lead abierto por contacto y publicacion. Las transiciones las valida el servicio con
 * `checkLeadTransition` de `@smartprop/shared`. `landingPageType` y `visitorDayHash` quedan nulos hasta M6.
 */
export class LeadModel extends Model<
  InferAttributes<LeadModel>,
  InferCreationAttributes<LeadModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare contactId: string;
  declare listingId: CreationOptional<string | null>;
  declare assignedUserId: CreationOptional<string | null>;
  declare status: CreationOptional<LeadStatus>;
  declare lostReason: CreationOptional<LeadLostReason | null>;
  declare source: LeadSource;
  declare channel: CreationOptional<TrafficChannel | null>;
  declare platform: CreationOptional<TrafficPlatform | null>;
  declare campaign: CreationOptional<string | null>;
  declare landingPageType: CreationOptional<MetricPageType | null>;
  declare locale: CreationOptional<ListingLocale | null>;
  declare visitorDayHash: CreationOptional<string | null>;
  declare seenAt: CreationOptional<Date | null>;
  declare firstResponseAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof LeadModel {
    return LeadModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        contactId: { type: DataTypes.UUID, allowNull: false },
        listingId: { type: DataTypes.UUID, allowNull: true },
        assignedUserId: { type: DataTypes.UUID, allowNull: true },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "new" },
        lostReason: { type: DataTypes.TEXT, allowNull: true },
        source: { type: DataTypes.TEXT, allowNull: false },
        channel: { type: DataTypes.TEXT, allowNull: true },
        platform: { type: DataTypes.TEXT, allowNull: true },
        campaign: { type: DataTypes.TEXT, allowNull: true },
        landingPageType: { type: DataTypes.TEXT, allowNull: true },
        locale: { type: DataTypes.TEXT, allowNull: true },
        visitorDayHash: { type: DataTypes.TEXT, allowNull: true },
        seenAt: { type: DataTypes.DATE, allowNull: true },
        firstResponseAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Lead", modelName: "Lead", freezeTableName: true },
    );
  }
}
