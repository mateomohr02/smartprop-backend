import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Marcador de dia resumido (L06): uno por tenant y dia. Guarda la ventana UTC `[windowStart, windowEnd)` que el resumen
 * cubrio y la zona con que se corto el dia. Es lo que hace al cron idempotente y lo unico que autoriza a borrar el crudo
 * (MET-07). Modelo de TENANT (guard del ORM + RLS); la PK es `(tenantId, day)`.
 */
export class MetricSummaryDayModel extends Model<
  InferAttributes<MetricSummaryDayModel>,
  InferCreationAttributes<MetricSummaryDayModel>
> {
  declare tenantId: string;
  declare day: string;
  declare timezone: string;
  declare windowStart: Date;
  declare windowEnd: Date;
  declare events: number;
  declare searches: number;
  declare uniqueVisitors: number;
  declare summarizedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof MetricSummaryDayModel {
    return MetricSummaryDayModel.init(
      {
        tenantId: { type: DataTypes.UUID, allowNull: false, primaryKey: true },
        day: { type: DataTypes.DATEONLY, allowNull: false, primaryKey: true },
        timezone: { type: DataTypes.TEXT, allowNull: false },
        windowStart: { type: DataTypes.DATE, allowNull: false },
        windowEnd: { type: DataTypes.DATE, allowNull: false },
        events: { type: DataTypes.INTEGER, allowNull: false },
        searches: { type: DataTypes.INTEGER, allowNull: false },
        uniqueVisitors: { type: DataTypes.INTEGER, allowNull: false },
        summarizedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "MetricSummaryDay",
        modelName: "MetricSummaryDay",
        freezeTableName: true,
        timestamps: false,
      },
    );
  }
}
