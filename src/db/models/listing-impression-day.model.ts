import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Apariciones de una publicacion en paginas de resultados de busqueda (D34): una fila por tenant, publicacion y dia del
 * calendario de `Tenant.timezone`, con el conteo. Agregado sin datos del visitante (ni hash, ni IP, ni dispositivo).
 * Modelo de TENANT (guard del ORM + RLS con FORCE); la PK es `(tenantId, listingId, day)`. Lo escribe SOLO la ingesta
 * (`UPSERT` incremental en `metric-ingest.repository.ts`) y lo lee el panel (`GET /metrics/listings/:id`). Permanente.
 */
export class ListingImpressionDayModel extends Model<
  InferAttributes<ListingImpressionDayModel>,
  InferCreationAttributes<ListingImpressionDayModel>
> {
  declare tenantId: string;
  declare listingId: string;
  declare day: string;
  declare count: number;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof ListingImpressionDayModel {
    return ListingImpressionDayModel.init(
      {
        tenantId: { type: DataTypes.UUID, allowNull: false, primaryKey: true },
        listingId: { type: DataTypes.UUID, allowNull: false, primaryKey: true },
        day: { type: DataTypes.DATEONLY, allowNull: false, primaryKey: true },
        count: { type: DataTypes.INTEGER, allowNull: false },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "ListingImpressionDay",
        modelName: "ListingImpressionDay",
        freezeTableName: true,
      },
    );
  }
}
