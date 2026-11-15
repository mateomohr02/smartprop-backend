import type { DeploymentStatus, ReleaseBranch } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Despliegue de una version (commit) de la plantilla en el sitio de un tenant (M9-02, L10). Lo escribe el script de
 * platform (rol `migrator`); la API solo lo lee para el backoffice (el rol `app` tiene `SELECT`).
 */
export class DeploymentModel extends Model<
  InferAttributes<DeploymentModel>,
  InferCreationAttributes<DeploymentModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare version: string;
  declare branch: ReleaseBranch;
  declare wave: number;
  declare status: DeploymentStatus;
  declare startedAt: CreationOptional<Date>;
  declare finishedAt: CreationOptional<Date | null>;
  declare smoke: CreationOptional<Record<string, unknown> | null>;
  declare rolledBackTo: CreationOptional<string | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof DeploymentModel {
    return DeploymentModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        version: { type: DataTypes.TEXT, allowNull: false },
        branch: { type: DataTypes.TEXT, allowNull: false },
        wave: { type: DataTypes.INTEGER, allowNull: false },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "pending" },
        startedAt: DataTypes.DATE,
        finishedAt: { type: DataTypes.DATE, allowNull: true },
        smoke: { type: DataTypes.JSONB, allowNull: true },
        rolledBackTo: { type: DataTypes.TEXT, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      { sequelize, tableName: "Deployment", modelName: "Deployment", freezeTableName: true },
    );
  }
}
