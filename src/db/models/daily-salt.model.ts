import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Sal diaria del hash del visitante (D3). Tabla GLOBAL sin `tenantId`, sin RLS y sin datos personales: una
 * sal aleatoria por dia UTC. La crea y la lee `DailySaltRepository` con SQL propio (INSERT ... ON CONFLICT DO
 * NOTHING); el modelo existe para que el registro de modelos y el catalogo de aislamiento la vean.
 */
export class DailySaltModel extends Model<
  InferAttributes<DailySaltModel>,
  InferCreationAttributes<DailySaltModel>
> {
  declare day: string;
  declare salt: string;
  declare createdAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof DailySaltModel {
    return DailySaltModel.init(
      {
        day: { type: DataTypes.DATEONLY, primaryKey: true },
        salt: { type: DataTypes.TEXT, allowNull: false },
        createdAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "DailySalt",
        modelName: "DailySalt",
        freezeTableName: true,
        updatedAt: false,
      },
    );
  }
}
