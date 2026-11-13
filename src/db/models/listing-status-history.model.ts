import type { ListingClosedReason, ListingStatus } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Una fila por transicion de una publicacion (de, a, usuario, fecha). APPEND-ONLY: el rol `app` solo tiene
 * `INSERT`/`SELECT` (modelo de TENANT). Sin `updatedAt`. `userId` no es FK: el id sobrevive a la baja del
 * usuario. `fromStatus` es nulo en la fila de creacion.
 */
export class ListingStatusHistoryModel extends Model<
  InferAttributes<ListingStatusHistoryModel>,
  InferCreationAttributes<ListingStatusHistoryModel>
> {
  declare id: CreationOptional<string>;
  declare tenantId: string;
  declare listingId: string;
  declare fromStatus: CreationOptional<ListingStatus | null>;
  declare toStatus: ListingStatus;
  declare closedReason: CreationOptional<ListingClosedReason | null>;
  declare userId: CreationOptional<string | null>;
  declare createdAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof ListingStatusHistoryModel {
    return ListingStatusHistoryModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        tenantId: { type: DataTypes.UUID, allowNull: false },
        listingId: { type: DataTypes.UUID, allowNull: false },
        fromStatus: { type: DataTypes.TEXT, allowNull: true },
        toStatus: { type: DataTypes.TEXT, allowNull: false },
        closedReason: { type: DataTypes.TEXT, allowNull: true },
        userId: { type: DataTypes.UUID, allowNull: true },
        createdAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "ListingStatusHistory",
        modelName: "ListingStatusHistory",
        freezeTableName: true,
        updatedAt: false,
      },
    );
  }
}
