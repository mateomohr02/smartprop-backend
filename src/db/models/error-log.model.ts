import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";
import type { ErrorLogSource, ErrorLogStatus } from "../constants.js";

/** Registro nativo de errores. Nunca guardar datos personales: mensaje y stack llegan ya filtrados. */
export class ErrorLogModel extends Model<
  InferAttributes<ErrorLogModel>,
  InferCreationAttributes<ErrorLogModel>
> {
  declare id: CreationOptional<string>;
  /** Hash de tipo de error + ruta + primera linea del stack; agrupa errores iguales. */
  declare fingerprint: string;
  declare source: ErrorLogSource;
  declare errorType: string;
  declare message: string;
  declare stack: string | null;
  declare route: string | null;
  declare method: string | null;
  declare tenantId: string | null;
  declare userId: string | null;
  declare browser: string | null;
  declare release: string | null;
  declare count: CreationOptional<number>;
  declare status: CreationOptional<ErrorLogStatus>;
  declare firstSeenAt: CreationOptional<Date>;
  declare lastSeenAt: CreationOptional<Date>;
  /** Para limitar a un email por fingerprint por hora. */
  declare lastAlertedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof ErrorLogModel {
    return ErrorLogModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        fingerprint: { type: DataTypes.TEXT, allowNull: false },
        source: { type: DataTypes.TEXT, allowNull: false },
        errorType: { type: DataTypes.TEXT, allowNull: false },
        message: { type: DataTypes.TEXT, allowNull: false },
        stack: { type: DataTypes.TEXT, allowNull: true },
        route: { type: DataTypes.TEXT, allowNull: true },
        method: { type: DataTypes.TEXT, allowNull: true },
        tenantId: { type: DataTypes.UUID, allowNull: true },
        userId: { type: DataTypes.UUID, allowNull: true },
        browser: { type: DataTypes.TEXT, allowNull: true },
        release: { type: DataTypes.TEXT, allowNull: true },
        count: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "open" },
        firstSeenAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
        lastSeenAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
        lastAlertedAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "ErrorLog", modelName: "ErrorLog", freezeTableName: true },
    );
  }
}
