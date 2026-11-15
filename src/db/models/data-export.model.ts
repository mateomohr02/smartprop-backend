import type { ExportDataset, ExportFormat, ExportStatus } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Pedido de exportacion de datos de UN tenant (M8-04; modelo de TENANT). Solo metadatos tecnicos: el contenido vive en
 * el archivo del almacen externo (`storageKey`) y vence a los 7 dias. El superadmin lo crea (politica de la 029) y lo lee;
 * el worker avanza el estado dentro del contexto del tenant.
 */
export class DataExportModel extends Model<
  InferAttributes<DataExportModel>,
  InferCreationAttributes<DataExportModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare status: CreationOptional<ExportStatus>;
  declare datasets: ExportDataset[];
  declare format: CreationOptional<ExportFormat>;
  declare requestedByRole: CreationOptional<"superadmin">;
  declare requestedAt: CreationOptional<Date>;
  declare readyAt: CreationOptional<Date | null>;
  declare expiresAt: CreationOptional<Date | null>;
  declare storageKey: CreationOptional<string | null>;
  /** Descargas entregadas (D25: maximo 3 por pedido). Solo la API del superadmin la incrementa. */
  declare downloadCount: CreationOptional<number>;
  /** Cuando se confirmo el borrado del archivo de un pedido fallido o colgado (D25). */
  declare fileDeletedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof DataExportModel {
    return DataExportModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "requested" },
        datasets: { type: DataTypes.ARRAY(DataTypes.TEXT), allowNull: false },
        format: { type: DataTypes.TEXT, allowNull: false, defaultValue: "csv" },
        requestedByRole: { type: DataTypes.TEXT, allowNull: false, defaultValue: "superadmin" },
        requestedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
        readyAt: { type: DataTypes.DATE, allowNull: true },
        expiresAt: { type: DataTypes.DATE, allowNull: true },
        storageKey: { type: DataTypes.TEXT, allowNull: true },
        downloadCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        fileDeletedAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "DataExport", modelName: "DataExport", freezeTableName: true },
    );
  }
}
