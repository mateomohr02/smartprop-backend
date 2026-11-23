import type {
  DeviceType,
  ListingLocale,
  MetricEventType,
  MetricPageType,
  SectionType,
  TrafficChannel,
  TrafficPlatform,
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
 * Resumen diario PERMANENTE de metricas (D3, L06): una fila por tenant, dia del calendario de `Tenant.timezone` y todas
 * las dimensiones. Modelo de TENANT (guard del ORM + RLS). Lo escribe SOLO el job nocturno (`UPSERT` por la clave
 * `MetricSummary_key`, con SQL propio en `metric-summary.repository.ts`); el panel lo lee. Sin datos personales.
 */
export class MetricSummaryModel extends Model<
  InferAttributes<MetricSummaryModel>,
  InferCreationAttributes<MetricSummaryModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare day: string;
  declare eventType: MetricEventType;
  declare pageType: MetricPageType | null;
  declare section: SectionType | null;
  declare entityId: string | null;
  declare channel: TrafficChannel | null;
  declare platform: TrafficPlatform | null;
  declare campaign: string | null;
  declare device: DeviceType | null;
  declare locale: ListingLocale | null;
  declare country: string | null;
  declare region: string | null;
  declare count: number;
  declare uniqueVisitors: number;
  declare entries: number;
  /** D33: entradas al sitio (solo `page_view`); 0 en el resto de los tipos. */
  declare visits: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof MetricSummaryModel {
    return MetricSummaryModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        day: { type: DataTypes.DATEONLY, allowNull: false },
        eventType: { type: DataTypes.TEXT, allowNull: false },
        pageType: { type: DataTypes.TEXT, allowNull: true },
        section: { type: DataTypes.TEXT, allowNull: true },
        entityId: { type: DataTypes.UUID, allowNull: true },
        channel: { type: DataTypes.TEXT, allowNull: true },
        platform: { type: DataTypes.TEXT, allowNull: true },
        campaign: { type: DataTypes.TEXT, allowNull: true },
        device: { type: DataTypes.TEXT, allowNull: true },
        locale: { type: DataTypes.TEXT, allowNull: true },
        country: { type: DataTypes.TEXT, allowNull: true },
        region: { type: DataTypes.TEXT, allowNull: true },
        count: { type: DataTypes.INTEGER, allowNull: false },
        uniqueVisitors: { type: DataTypes.INTEGER, allowNull: false },
        entries: { type: DataTypes.INTEGER, allowNull: false },
        visits: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "MetricSummary",
        modelName: "MetricSummary",
        freezeTableName: true,
      },
    );
  }
}
