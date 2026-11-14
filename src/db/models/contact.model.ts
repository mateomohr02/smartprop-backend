import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Persona que consulta (D6, modelo de TENANT; dato personal). Deduplicada por tenant + email o telefono
 * normalizado (indices unicos parciales). `nameNorm` es una columna generada solo de lectura para la busqueda:
 * no esta en el modelo. El rol `app` no actualiza contactos en M5 (solo SELECT e INSERT).
 */
export class ContactModel extends Model<
  InferAttributes<ContactModel>,
  InferCreationAttributes<ContactModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare name: string;
  /** Email en minusculas. Al menos email o telefono (salvo anonimizado). */
  declare emailNorm: string | null;
  /** Telefono E.164 (`libphonenumber`). */
  declare phoneE164: string | null;
  declare anonymizedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof ContactModel {
    return ContactModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        name: { type: DataTypes.TEXT, allowNull: false },
        emailNorm: { type: DataTypes.TEXT, allowNull: true },
        phoneE164: { type: DataTypes.TEXT, allowNull: true },
        anonymizedAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Contact", modelName: "Contact", freezeTableName: true },
    );
  }
}
