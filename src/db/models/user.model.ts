import type { UserRole } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

export class UserModel extends Model<
  InferAttributes<UserModel>,
  InferCreationAttributes<UserModel>
> {
  declare id: CreationOptional<string>;
  /** Nulo solo si `role = 'superadmin'` (CHECK en la DB). */
  declare tenantId: string | null;
  declare role: UserRole;
  declare email: string;
  /** Email en minusculas; unico global. */
  declare emailNorm: string;
  /** Nombre de la persona (1 a 120 caracteres). */
  declare name: string;
  declare passwordHash: string;
  /** Obligatorio si `role = 'superadmin'` (CHECK en la DB). */
  declare totpSecretEnc: string | null;
  declare isActive: CreationOptional<boolean>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof UserModel {
    return UserModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: true },
        role: { type: DataTypes.TEXT, allowNull: false },
        email: { type: DataTypes.TEXT, allowNull: false },
        emailNorm: { type: DataTypes.TEXT, allowNull: false },
        name: { type: DataTypes.TEXT, allowNull: false },
        passwordHash: { type: DataTypes.TEXT, allowNull: false },
        totpSecretEnc: { type: DataTypes.TEXT, allowNull: true },
        isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "User", modelName: "User", freezeTableName: true },
    );
  }
}
