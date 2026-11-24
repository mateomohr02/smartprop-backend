import type {
  BillingCurrency,
  BillingCycle,
  PaymentProvider,
  SubscriptionStatus,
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
 * Suscripcion de un tenant (M8-02; modelo de TENANT). Una por tenant. `featuresSnapshot` se lee SIEMPRE con
 * `featuresFromSnapshot` de `@smartprop/shared` (tolerante y cerrado ante datos hostiles). `currentPeriodEnd` es un
 * `DATEONLY` (dia del calendario del tenant, `YYYY-MM-DD`). `pendingPlanId`/`pendingProviderSubscriptionId`: alta o
 * cambio de plan todavia sin cobrar (ver la migracion 026).
 */
export class SubscriptionModel extends Model<
  InferAttributes<SubscriptionModel>,
  InferCreationAttributes<SubscriptionModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare planId: string;
  declare status: CreationOptional<SubscriptionStatus>;
  declare featuresSnapshot: unknown;
  declare priceSnapshot: number;
  declare currency: CreationOptional<BillingCurrency>;
  declare billingCycle: CreationOptional<BillingCycle>;
  declare currentPeriodEnd: CreationOptional<string | null>;
  declare paymentProvider: CreationOptional<PaymentProvider>;
  declare providerSubscriptionId: CreationOptional<string | null>;
  declare pendingPlanId: CreationOptional<string | null>;
  declare pendingProviderSubscriptionId: CreationOptional<string | null>;
  /** Precio fijado por el checkout para el cambio pendiente: el monto que se espera en su primer pago. */
  declare pendingPriceSnapshot: CreationOptional<number | null>;
  /** D43.5: ciclo del cambio programado (downgrade o cambio de periodo); solo con un plan pendiente. */
  declare pendingBillingCycle: CreationOptional<BillingCycle | null>;
  /** D43.5: monto que la preaprobacion debe tener en Mercado Pago tras un upgrade; no nulo = sincronizacion pendiente. */
  declare providerAmountTarget: CreationOptional<number | null>;
  /** Monto con que se cobraba la preaprobacion ANTES de la marca: valido junto a `priceSnapshot` mientras la marca este activa. */
  declare providerAmountPrevious: CreationOptional<number | null>;
  /** Desde cuando esta puesta la marca `providerAmountTarget` (para alertar si no se sincroniza). */
  declare providerAmountTargetSince: CreationOptional<Date | null>;
  /** Montos empujados a Mercado Pago con un PUT (o en vuelo) desde que esta puesta la marca: tambien pueden estar cobrandose. */
  declare providerAmountPushed: CreationOptional<number[] | null>;
  /** Preaprobacion vigente que la API cancelo al autorizarse la del cambio programado: su `cancelled` es un eco, no una baja de MP. */
  declare supersededProviderSubscriptionId: CreationOptional<string | null>;
  /** D43.7: Mercado Pago informo la preaprobacion vigente como cancelada. */
  declare providerCancelledAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof SubscriptionModel {
    return SubscriptionModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        planId: { type: DataTypes.UUID, allowNull: false },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "active" },
        featuresSnapshot: { type: DataTypes.JSONB, allowNull: false },
        priceSnapshot: { type: DataTypes.INTEGER, allowNull: false },
        currency: { type: DataTypes.TEXT, allowNull: false, defaultValue: "ARS" },
        billingCycle: { type: DataTypes.TEXT, allowNull: false, defaultValue: "monthly" },
        currentPeriodEnd: { type: DataTypes.DATEONLY, allowNull: true },
        paymentProvider: { type: DataTypes.TEXT, allowNull: false, defaultValue: "mercadopago" },
        providerSubscriptionId: { type: DataTypes.TEXT, allowNull: true },
        pendingPlanId: { type: DataTypes.UUID, allowNull: true },
        pendingProviderSubscriptionId: { type: DataTypes.TEXT, allowNull: true },
        pendingPriceSnapshot: { type: DataTypes.INTEGER, allowNull: true },
        pendingBillingCycle: { type: DataTypes.TEXT, allowNull: true },
        providerAmountTarget: { type: DataTypes.INTEGER, allowNull: true },
        providerAmountPrevious: { type: DataTypes.INTEGER, allowNull: true },
        providerAmountTargetSince: { type: DataTypes.DATE, allowNull: true },
        providerAmountPushed: { type: DataTypes.ARRAY(DataTypes.INTEGER), allowNull: true },
        supersededProviderSubscriptionId: { type: DataTypes.TEXT, allowNull: true },
        providerCancelledAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Subscription", modelName: "Subscription", freezeTableName: true },
    );
  }
}
