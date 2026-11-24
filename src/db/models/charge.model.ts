import type {
  BillingCurrency,
  BillingCycle,
  ChargeKind,
  ChargeStatus,
  SetupPriceVariant,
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
 * Pago unico con Checkout Pro (D43.1; modelo de TENANT): la configuracion y el prorrateo de un upgrade. `amount` es una COPIA
 * del precio del servidor al crear el link (nunca viene del cliente) y se compara EXACTO con el pago consultado. Sin datos del
 * pagador. `external_reference` = `chg:<id>`.
 */
export class ChargeModel extends Model<
  InferAttributes<ChargeModel>,
  InferCreationAttributes<ChargeModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare kind: ChargeKind;
  declare status: CreationOptional<ChargeStatus>;
  declare planId: string;
  declare billingCycle: BillingCycle;
  declare amount: number;
  declare currency: CreationOptional<BillingCurrency>;
  /** Solo prorrateo: precio del plan nuevo en el ciclo actual, fijado al crear el link. */
  declare targetAmount: CreationOptional<number | null>;
  declare priceVariant: CreationOptional<SetupPriceVariant | null>;
  declare providerPreferenceId: CreationOptional<string | null>;
  declare checkoutUrl: CreationOptional<string | null>;
  declare expiresAt: CreationOptional<Date | null>;
  /** Solo prorrateo: `Subscription.currentPeriodEnd` vigente al crearlo; si el periodo avanzo al acreditarse, queda retenido. */
  declare referencePeriodEnd: CreationOptional<string | null>;
  declare paidAt: CreationOptional<Date | null>;
  declare canceledAt: CreationOptional<Date | null>;
  declare waivedReason: CreationOptional<string | null>;
  declare createdByUserId: CreationOptional<string | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof ChargeModel {
    return ChargeModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        kind: { type: DataTypes.TEXT, allowNull: false },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "pending" },
        planId: { type: DataTypes.UUID, allowNull: false },
        billingCycle: { type: DataTypes.TEXT, allowNull: false },
        amount: { type: DataTypes.INTEGER, allowNull: false },
        currency: { type: DataTypes.TEXT, allowNull: false, defaultValue: "ARS" },
        targetAmount: { type: DataTypes.INTEGER, allowNull: true },
        priceVariant: { type: DataTypes.TEXT, allowNull: true },
        providerPreferenceId: { type: DataTypes.TEXT, allowNull: true },
        checkoutUrl: { type: DataTypes.TEXT, allowNull: true },
        expiresAt: { type: DataTypes.DATE, allowNull: true },
        referencePeriodEnd: { type: DataTypes.DATEONLY, allowNull: true },
        paidAt: { type: DataTypes.DATE, allowNull: true },
        canceledAt: { type: DataTypes.DATE, allowNull: true },
        waivedReason: { type: DataTypes.TEXT, allowNull: true },
        createdByUserId: { type: DataTypes.UUID, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Charge", modelName: "Charge", freezeTableName: true },
    );
  }
}
