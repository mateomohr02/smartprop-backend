import type { BillingCurrency, BillingCycle } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Precio de un plan en un ciclo (D43.4; modelo GLOBAL como `Plan`: catalogo sin `tenantId` ni datos personales). Solo lectura
 * para el rol `app`; los precios los carga el seed con el rol `migrator` (D24.1). Entero en la unidad minima de ARS.
 */
export class PlanPriceModel extends Model<
  InferAttributes<PlanPriceModel>,
  InferCreationAttributes<PlanPriceModel>
> {
  declare id: CreationOptional<string>;
  declare planId: string;
  declare billingCycle: BillingCycle;
  declare amount: number;
  declare currency: CreationOptional<BillingCurrency>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof PlanPriceModel {
    return PlanPriceModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        planId: { type: DataTypes.UUID, allowNull: false },
        billingCycle: { type: DataTypes.TEXT, allowNull: false },
        amount: { type: DataTypes.INTEGER, allowNull: false },
        currency: { type: DataTypes.TEXT, allowNull: false, defaultValue: "ARS" },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "PlanPrice", modelName: "PlanPrice", freezeTableName: true },
    );
  }
}
