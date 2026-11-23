import type {
  DeviceType,
  Locale,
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
 * Evento crudo de metricas (D3, L05). APPEND-ONLY (el rol `app` solo tiene SELECT e INSERT) y PARTICIONADO por
 * dia UTC (`day`): la tabla fisica es el padre `MetricEvent`; Postgres enruta cada fila a su particion. Sin
 * IP, sin user-agent y sin URL: solo el hash diario del visitante. Modelo de TENANT (guard del ORM + RLS).
 * La clave primaria real es `(day, id)`; el modelo solo usa `id` porque nunca se lee por clave.
 */
export class MetricEventModel extends Model<
  InferAttributes<MetricEventModel>,
  InferCreationAttributes<MetricEventModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  /** Fecha UTC de `occurredAt` (clave de particion). */
  declare day: string;
  declare eventType: MetricEventType;
  declare pageType: MetricPageType | null;
  declare section: SectionType | null;
  declare listingId: string | null;
  declare postId: string | null;
  /** D33: solo `page_view`. `null` = entrada (sitio anterior a D33); `false` = navegacion interna, recarga o atras. */
  declare entry: boolean | null;
  declare channel: TrafficChannel | null;
  declare platform: TrafficPlatform | null;
  declare campaign: string | null;
  declare device: DeviceType;
  declare locale: Locale;
  declare country: string | null;
  declare region: string | null;
  declare visitorDayHash: string;
  declare occurredAt: Date;

  static initModel(sequelize: Sequelize): typeof MetricEventModel {
    return MetricEventModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        day: { type: DataTypes.DATEONLY, allowNull: false },
        eventType: { type: DataTypes.TEXT, allowNull: false },
        pageType: { type: DataTypes.TEXT, allowNull: true },
        section: { type: DataTypes.TEXT, allowNull: true },
        listingId: { type: DataTypes.UUID, allowNull: true },
        postId: { type: DataTypes.UUID, allowNull: true },
        entry: { type: DataTypes.BOOLEAN, allowNull: true },
        channel: { type: DataTypes.TEXT, allowNull: true },
        platform: { type: DataTypes.TEXT, allowNull: true },
        campaign: { type: DataTypes.TEXT, allowNull: true },
        device: { type: DataTypes.TEXT, allowNull: false },
        locale: { type: DataTypes.TEXT, allowNull: false },
        country: { type: DataTypes.TEXT, allowNull: true },
        region: { type: DataTypes.TEXT, allowNull: true },
        visitorDayHash: { type: DataTypes.TEXT, allowNull: false },
        occurredAt: { type: DataTypes.DATE, allowNull: false },
      },
      {
        sequelize,
        tableName: "MetricEvent",
        modelName: "MetricEvent",
        freezeTableName: true,
        timestamps: false,
      },
    );
  }
}
