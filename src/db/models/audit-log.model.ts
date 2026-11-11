import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/** Solo `INSERT`/`SELECT` (M1-03 lo impone con permisos). Sin `updatedAt`. Excluir campos secretos de `before`/`after`. */
export class AuditLogModel extends Model<
  InferAttributes<AuditLogModel>,
  InferCreationAttributes<AuditLogModel>
> {
  declare id: CreationOptional<string>;
  /** Nulo en acciones de superadmin fuera de un tenant. */
  declare tenantId: string | null;
  declare userId: string | null;
  declare entity: string;
  declare entityId: string;
  declare action: string;
  declare before: CreationOptional<Record<string, unknown> | null>;
  declare after: CreationOptional<Record<string, unknown> | null>;
  declare createdAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof AuditLogModel {
    return AuditLogModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: true },
        userId: { type: DataTypes.UUID, allowNull: true },
        entity: { type: DataTypes.TEXT, allowNull: false },
        entityId: { type: DataTypes.UUID, allowNull: false },
        action: { type: DataTypes.TEXT, allowNull: false },
        before: { type: DataTypes.JSONB, allowNull: true },
        after: { type: DataTypes.JSONB, allowNull: true },
        createdAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "AuditLog",
        modelName: "AuditLog",
        freezeTableName: true,
        updatedAt: false,
      },
    );
  }
}
