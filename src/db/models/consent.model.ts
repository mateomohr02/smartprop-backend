import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Consentimiento aceptado por un contacto (D6, Ley 25.326; modelo de TENANT). APPEND-ONLY: el rol `app` solo
 * tiene SELECT e INSERT. `textVersion` es la version del texto de privacidad que vio (entero 1..9999). Sin
 * `createdAt`/`updatedAt`: la fecha es `acceptedAt`.
 */
export class ConsentModel extends Model<
  InferAttributes<ConsentModel>,
  InferCreationAttributes<ConsentModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare contactId: string;
  declare textVersion: number;
  declare acceptedAt: Date;

  static initModel(sequelize: Sequelize): typeof ConsentModel {
    return ConsentModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        contactId: { type: DataTypes.UUID, allowNull: false },
        textVersion: { type: DataTypes.INTEGER, allowNull: false },
        acceptedAt: { type: DataTypes.DATE, allowNull: false },
      },
      {
        sequelize,
        tableName: "Consent",
        modelName: "Consent",
        freezeTableName: true,
        timestamps: false,
      },
    );
  }
}
