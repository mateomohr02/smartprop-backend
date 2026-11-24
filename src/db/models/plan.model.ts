import type { BillingCurrency, BillingCycle, FeatureKey, PlanSlug } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Plan comercial (M8-02; modelo GLOBAL: catalogo sin datos personales ni `tenantId`, excepcion justificada del catalogo de
 * aislamiento). Solo lectura para el rol `app`: las features salen de `PLAN_FEATURES` (D5) y los precios los carga el
 * seed con el rol `migrator` (D24). `priceAmount` es un entero en la unidad minima (centavos de ARS).
 */
export class PlanModel extends Model<
  InferAttributes<PlanModel>,
  InferCreationAttributes<PlanModel>
> {
  declare id: CreationOptional<string>;
  declare slug: PlanSlug;
  declare name: string;
  /** Claves de feature (jsonb); se lee con `featuresFromSnapshot` (tolerante) y nunca se confia en su forma. */
  declare features: FeatureKey[];
  declare priceAmount: number;
  declare currency: CreationOptional<BillingCurrency>;
  declare billingCycle: CreationOptional<BillingCycle>;
  declare isSellable: CreationOptional<boolean>;
  /** Arancel de configuracion de lista y «en llamada» (D14, D43.2), unidad minima de ARS. 0 = sin precio cargado: no se genera link. */
  declare setupListAmount: CreationOptional<number>;
  declare setupCallAmount: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof PlanModel {
    return PlanModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        slug: { type: DataTypes.TEXT, allowNull: false },
        name: { type: DataTypes.TEXT, allowNull: false },
        features: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
        priceAmount: { type: DataTypes.INTEGER, allowNull: false },
        currency: { type: DataTypes.TEXT, allowNull: false, defaultValue: "ARS" },
        billingCycle: { type: DataTypes.TEXT, allowNull: false, defaultValue: "monthly" },
        isSellable: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        setupListAmount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        setupCallAmount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Plan", modelName: "Plan", freezeTableName: true },
    );
  }
}
