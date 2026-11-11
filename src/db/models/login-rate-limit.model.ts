import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/** Tabla global de infraestructura (sin `tenantId`): solo hashes, sin datos personales en claro. */
export class LoginRateLimitModel extends Model<
  InferAttributes<LoginRateLimitModel>,
  InferCreationAttributes<LoginRateLimitModel>
> {
  declare id: CreationOptional<string>;
  declare keyHash: string;
  declare windowStart: Date;
  declare attempts: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof LoginRateLimitModel {
    return LoginRateLimitModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        keyHash: { type: DataTypes.TEXT, allowNull: false },
        windowStart: { type: DataTypes.DATE, allowNull: false },
        attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "LoginRateLimit",
        modelName: "LoginRateLimit",
        freezeTableName: true,
      },
    );
  }
}
