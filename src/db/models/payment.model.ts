import type { BillingCurrency, PaymentProvider, PaymentStatus } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Cobro de una suscripcion (M8-02; modelo de TENANT). `providerPaymentId` es unico por proveedor (idempotencia de los
 * webhooks); `appliedKey` es la clave del ultimo estado aplicado. Sin datos del pagador ni de la tarjeta.
 */
export class PaymentModel extends Model<
  InferAttributes<PaymentModel>,
  InferCreationAttributes<PaymentModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  /** Una suscripcion O un cobro (D43.1): exactamente uno de los dos (CHECK). */
  declare subscriptionId: CreationOptional<string | null>;
  declare chargeId: CreationOptional<string | null>;
  declare provider: CreationOptional<PaymentProvider>;
  declare providerPaymentId: string;
  declare status: PaymentStatus;
  declare amount: number;
  declare currency: CreationOptional<BillingCurrency>;
  declare appliedKey: string;
  declare paidAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof PaymentModel {
    return PaymentModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        subscriptionId: { type: DataTypes.UUID, allowNull: true },
        chargeId: { type: DataTypes.UUID, allowNull: true },
        provider: { type: DataTypes.TEXT, allowNull: false, defaultValue: "mercadopago" },
        providerPaymentId: { type: DataTypes.TEXT, allowNull: false },
        status: { type: DataTypes.TEXT, allowNull: false },
        amount: { type: DataTypes.INTEGER, allowNull: false },
        currency: { type: DataTypes.TEXT, allowNull: false, defaultValue: "ARS" },
        appliedKey: { type: DataTypes.TEXT, allowNull: false },
        paidAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Payment", modelName: "Payment", freezeTableName: true },
    );
  }
}
