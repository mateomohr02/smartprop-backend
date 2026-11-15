import type { ListingOperation, PriceCurrency, SearchBedroomsBucket } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Resumen de busquedas por combinacion en rangos (D3, L06): operacion, tipo, localidad, barrio, dormitorios y rango de
 * precio por dia, con las busquedas y las que dieron 0 resultados. Modelo de TENANT (guard del ORM + RLS). Lo escribe
 * solo el job nocturno; el panel lo lee (demanda insatisfecha). Los ids del catalogo no llevan FK: el alias de un barrio
 * fusionado se resuelve al leer. `bigint` (precios) llega de `pg` como texto.
 */
export class SearchSummaryModel extends Model<
  InferAttributes<SearchSummaryModel>,
  InferCreationAttributes<SearchSummaryModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare day: string;
  declare operation: ListingOperation | null;
  declare propertyTypeId: string | null;
  declare localityId: string | null;
  declare neighborhoodId: string | null;
  declare bedroomsBucket: SearchBedroomsBucket;
  declare currency: PriceCurrency | null;
  declare priceMin: number | null;
  declare priceMax: number | null;
  declare searches: number;
  declare zeroResults: number;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof SearchSummaryModel {
    return SearchSummaryModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        day: { type: DataTypes.DATEONLY, allowNull: false },
        operation: { type: DataTypes.TEXT, allowNull: true },
        propertyTypeId: { type: DataTypes.UUID, allowNull: true },
        localityId: { type: DataTypes.UUID, allowNull: true },
        neighborhoodId: { type: DataTypes.UUID, allowNull: true },
        bedroomsBucket: { type: DataTypes.TEXT, allowNull: false },
        currency: { type: DataTypes.TEXT, allowNull: true },
        priceMin: { type: DataTypes.BIGINT, allowNull: true },
        priceMax: { type: DataTypes.BIGINT, allowNull: true },
        searches: { type: DataTypes.INTEGER, allowNull: false },
        zeroResults: { type: DataTypes.INTEGER, allowNull: false },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "SearchSummary",
        modelName: "SearchSummary",
        freezeTableName: true,
      },
    );
  }
}
