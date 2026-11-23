import type {
  ListingClosedReason,
  ListingOperation,
  ListingStatus,
  PriceCurrency,
} from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/** `bigint` de Postgres llega como texto: el tope de un monto (MAX_AMOUNT) cabe en un entero seguro de JS. */
function bigintToNumber(raw: unknown): number | null {
  return raw === null || raw === undefined ? null : Number(raw);
}

/**
 * Publicacion de un inmueble (D12, L02; modelo de TENANT). Montos enteros en la unidad minima.
 * La base impone la maquina de estados (trigger `listing_enforce_transition`): `closed` no se reabre y
 * `draft` no se alcanza por UPDATE. Las transiciones y su historial los ejecuta el servicio (M3-03).
 */
export class ListingModel extends Model<
  InferAttributes<ListingModel>,
  InferCreationAttributes<ListingModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare propertyId: string;
  declare operation: ListingOperation;
  declare status: CreationOptional<ListingStatus>;
  declare closedReason: CreationOptional<ListingClosedReason | null>;
  /** Nulo solo en un borrador. */
  declare priceAmount: CreationOptional<number | null>;
  declare priceCurrency: PriceCurrency;
  declare priceVisible: CreationOptional<boolean>;
  declare expensesAmountArs: CreationOptional<number | null>;
  /** D32: hay financiacion. Si es `false`, `financingDetail` es siempre `null` (CHECK en la base). */
  declare financingAvailable: CreationOptional<boolean>;
  /** D32: texto plano (<= 500) con las condiciones de financiacion. */
  declare financingDetail: CreationOptional<string | null>;
  declare isFeatured: CreationOptional<boolean>;
  declare agentId: CreationOptional<string | null>;
  declare publishedAt: CreationOptional<Date | null>;
  declare closedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof ListingModel {
    return ListingModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        propertyId: { type: DataTypes.UUID, allowNull: false },
        operation: { type: DataTypes.TEXT, allowNull: false },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "draft" },
        closedReason: { type: DataTypes.TEXT, allowNull: true },
        priceAmount: {
          type: DataTypes.BIGINT,
          allowNull: true,
          get(this: ListingModel) {
            return bigintToNumber(this.getDataValue("priceAmount"));
          },
        },
        priceCurrency: { type: DataTypes.TEXT, allowNull: false },
        priceVisible: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        expensesAmountArs: {
          type: DataTypes.BIGINT,
          allowNull: true,
          get(this: ListingModel) {
            return bigintToNumber(this.getDataValue("expensesAmountArs"));
          },
        },
        financingAvailable: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        financingDetail: { type: DataTypes.TEXT, allowNull: true },
        isFeatured: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        agentId: { type: DataTypes.UUID, allowNull: true },
        publishedAt: { type: DataTypes.DATE, allowNull: true },
        closedAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Listing", modelName: "Listing", freezeTableName: true },
    );
  }
}
