import type { ChecklistItemStatus, OnboardingChecklistItem } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/** Un item de la checklist guiada de un tenant (DNS, email, Search Console; RT-18). Sin fila = pendiente. */
export class OnboardingChecklistItemModel extends Model<
  InferAttributes<OnboardingChecklistItemModel>,
  InferCreationAttributes<OnboardingChecklistItemModel>
> {
  declare tenantId: string;
  declare item: OnboardingChecklistItem;
  declare status: ChecklistItemStatus;
  declare note: string | null;
  declare completedAt: Date | null;
  /** Id del superadmin que lo resolvio (sin datos personales). */
  declare completedBy: string | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof OnboardingChecklistItemModel {
    return OnboardingChecklistItemModel.init(
      {
        tenantId: { type: DataTypes.UUID, primaryKey: true },
        item: { type: DataTypes.TEXT, primaryKey: true },
        status: { type: DataTypes.TEXT, allowNull: false, defaultValue: "pending" },
        note: { type: DataTypes.TEXT, allowNull: true },
        completedAt: { type: DataTypes.DATE, allowNull: true },
        completedBy: { type: DataTypes.UUID, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "OnboardingChecklistItem",
        modelName: "OnboardingChecklistItem",
        freezeTableName: true,
      },
    );
  }
}
