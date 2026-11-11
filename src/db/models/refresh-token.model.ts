import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

export class RefreshTokenModel extends Model<
  InferAttributes<RefreshTokenModel>,
  InferCreationAttributes<RefreshTokenModel>
> {
  declare id: CreationOptional<string>;
  declare userId: string;
  /** Nulo si el usuario es superadmin. */
  declare tenantId: string | null;
  /** Solo el hash; nunca el token. */
  declare tokenHash: string;
  /** Familia de rotacion: si se reutiliza un token ya rotado se revoca toda la familia. */
  declare familyId: string;
  declare replacedBy: CreationOptional<string | null>;
  declare expiresAt: Date;
  declare revokedAt: CreationOptional<Date | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof RefreshTokenModel {
    return RefreshTokenModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        userId: { type: DataTypes.UUID, allowNull: false },
        tenantId: { type: DataTypes.UUID, allowNull: true },
        tokenHash: { type: DataTypes.TEXT, allowNull: false },
        familyId: { type: DataTypes.UUID, allowNull: false },
        replacedBy: { type: DataTypes.UUID, allowNull: true },
        expiresAt: { type: DataTypes.DATE, allowNull: false },
        revokedAt: { type: DataTypes.DATE, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "RefreshToken", modelName: "RefreshToken", freezeTableName: true },
    );
  }
}
