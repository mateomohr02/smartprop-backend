import type { ListingOperation, Locale, PriceCurrency } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Busqueda cruda del sitio (D3): filtros normalizados (slugs de catalogo, precios en unidad minima) y cantidad
 * de resultados. Sin texto libre ni datos del visitante (solo el hash diario). Retencion de 30 dias. Modelo de
 * TENANT (guard del ORM + RLS). `bigint` (precios) llega de `pg` como texto: el repositorio no lo lee de vuelta.
 */
export class SearchEventModel extends Model<
  InferAttributes<SearchEventModel>,
  InferCreationAttributes<SearchEventModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare day: string;
  declare occurredAt: Date;
  declare visitorDayHash: string;
  declare filtersKey: string;
  declare locale: Locale;
  declare operation: ListingOperation | null;
  declare propertyType: string | null;
  declare locality: string | null;
  declare neighborhood: string | null;
  declare currency: PriceCurrency | null;
  declare priceMin: number | null;
  declare priceMax: number | null;
  declare rooms: number | null;
  declare bedrooms: number | null;
  declare resultCount: number;

  static initModel(sequelize: Sequelize): typeof SearchEventModel {
    return SearchEventModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        day: { type: DataTypes.DATEONLY, allowNull: false },
        occurredAt: { type: DataTypes.DATE, allowNull: false },
        visitorDayHash: { type: DataTypes.TEXT, allowNull: false },
        filtersKey: { type: DataTypes.TEXT, allowNull: false },
        locale: { type: DataTypes.TEXT, allowNull: false },
        operation: { type: DataTypes.TEXT, allowNull: true },
        propertyType: { type: DataTypes.TEXT, allowNull: true },
        locality: { type: DataTypes.TEXT, allowNull: true },
        neighborhood: { type: DataTypes.TEXT, allowNull: true },
        currency: { type: DataTypes.TEXT, allowNull: true },
        priceMin: { type: DataTypes.BIGINT, allowNull: true },
        priceMax: { type: DataTypes.BIGINT, allowNull: true },
        rooms: { type: DataTypes.INTEGER, allowNull: true },
        bedrooms: { type: DataTypes.INTEGER, allowNull: true },
        resultCount: { type: DataTypes.INTEGER, allowNull: false },
      },
      {
        sequelize,
        tableName: "SearchEvent",
        modelName: "SearchEvent",
        freezeTableName: true,
        timestamps: false,
      },
    );
  }
}
