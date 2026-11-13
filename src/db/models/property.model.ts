import type { PropertyCondition } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Inmueble (D12, E02). Modelo de TENANT: el guard del ORM exige `tenantId` en el `where` y RLS lo filtra.
 *
 * - `lat`/`lng` son las columnas que se escriben (CHECK de Argentina y de pares en la base). `geo`
 *   (`point` generado, solo para el indice GiST del mapa) y `addressNorm` (generada con `catalog_norm`,
 *   para la busqueda por direccion) NO se mapean: nunca se escriben; se consultan con SQL crudo.
 * - `localityId` es nulo en un borrador y obligatorio al publicar (lo valida el servicio).
 * - `neighborhoodId` referencia una tabla global: el servicio valida el barrio con un SELECT bajo RLS
 *   ANTES de insertar (la FK ignora RLS; ver `inventory-schema.int.test.ts`).
 */
export class PropertyModel extends Model<
  InferAttributes<PropertyModel>,
  InferCreationAttributes<PropertyModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare propertyTypeId: string;
  declare localityId: CreationOptional<string | null>;
  declare neighborhoodId: CreationOptional<string | null>;
  declare address: string;
  declare lat: CreationOptional<number | null>;
  declare lng: CreationOptional<number | null>;
  declare showExactLocation: CreationOptional<boolean>;
  declare coveredM2: CreationOptional<number | null>;
  declare totalM2: CreationOptional<number | null>;
  declare rooms: CreationOptional<number | null>;
  declare bedrooms: CreationOptional<number | null>;
  declare bathrooms: CreationOptional<number | null>;
  declare condition: CreationOptional<PropertyCondition | null>;
  declare ageYears: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof PropertyModel {
    return PropertyModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        propertyTypeId: { type: DataTypes.UUID, allowNull: false },
        localityId: { type: DataTypes.UUID, allowNull: true },
        neighborhoodId: { type: DataTypes.UUID, allowNull: true },
        address: { type: DataTypes.TEXT, allowNull: false },
        lat: { type: DataTypes.DOUBLE, allowNull: true },
        lng: { type: DataTypes.DOUBLE, allowNull: true },
        showExactLocation: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        coveredM2: { type: DataTypes.INTEGER, allowNull: true },
        totalM2: { type: DataTypes.INTEGER, allowNull: true },
        rooms: { type: DataTypes.INTEGER, allowNull: true },
        bedrooms: { type: DataTypes.INTEGER, allowNull: true },
        bathrooms: { type: DataTypes.INTEGER, allowNull: true },
        condition: { type: DataTypes.TEXT, allowNull: true },
        ageYears: { type: DataTypes.INTEGER, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Property", modelName: "Property", freezeTableName: true },
    );
  }
}
