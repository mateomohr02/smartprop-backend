import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Consulta comercial a SmartProp (M10-02). Tabla GLOBAL: sin `tenantId` ni RLS por tenant (ver la migracion 040). Contiene datos
 * personales de quien escribio (nombre, email, telefono, mensaje), que la retencion anula a los 90 dias. SOLO la usan el modulo
 * `commercial` y el job de retencion; ninguna ruta ni modelo de tenant la lee.
 */
export class CommercialInquiryModel extends Model<
  InferAttributes<CommercialInquiryModel>,
  InferCreationAttributes<CommercialInquiryModel>
> {
  declare id: CreationOptional<string>;
  declare name: string | null;
  declare email: string | null;
  declare phone: CreationOptional<string | null>;
  declare message: string | null;
  declare consentTextVersion: number;
  declare readAt: CreationOptional<Date | null>;
  declare archivedAt: CreationOptional<Date | null>;
  declare anonymizedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof CommercialInquiryModel {
    return CommercialInquiryModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        name: { type: DataTypes.TEXT, allowNull: true },
        email: { type: DataTypes.TEXT, allowNull: true },
        phone: { type: DataTypes.TEXT, allowNull: true },
        message: { type: DataTypes.TEXT, allowNull: true },
        consentTextVersion: { type: DataTypes.INTEGER, allowNull: false },
        readAt: { type: DataTypes.DATE, allowNull: true },
        archivedAt: { type: DataTypes.DATE, allowNull: true },
        anonymizedAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "CommercialInquiry",
        modelName: "CommercialInquiry",
        freezeTableName: true,
      },
    );
  }
}
