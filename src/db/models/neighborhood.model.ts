import type { NeighborhoodReviewStatus } from "@smartprop/shared";
import {
  type CreationOptional,
  DataTypes,
  type InferAttributes,
  type InferCreationAttributes,
  Model,
  type Sequelize,
} from "sequelize";

/**
 * Barrio (D9 y su ampliacion del 2026-11-12). NO es un modelo de tenant (no lleva `tenantId`: el guard del
 * ORM no aplica) pero SI tiene RLS, y lo que cada rol ve depende de `app.tenant_id` / `app.role`:
 * - todos ven los `approved` (incluye alias aprobados);
 * - la inmobiliaria creadora ve ademas sus `pending_review`; el superadmin ve todos;
 * - el tenant solo INSERTA (como `pending_review`, con `createdByTenantId = app.tenant_id`).
 *
 * USAR SIEMPRE dentro de la transaccion del contexto (`withTenantContext` / `withSuperadminContext`, o
 * la del request) y pasarla explicita (`{ transaction: context.transaction }`): como no es un modelo de
 * tenant, el guard del ORM no la inyecta. Fuera de ella no hay `app.tenant_id` y la consulta devuelve solo
 * aprobados (falla cerrado, nunca de mas). `createdByTenantId` lo fija el servicio con el tenant del contexto, jamas el body.
 * `nameNorm` es una columna generada por la base: no se escribe.
 */
export class NeighborhoodModel extends Model<
  InferAttributes<NeighborhoodModel>,
  InferCreationAttributes<NeighborhoodModel>
> {
  declare id: CreationOptional<string>;
  declare localityId: string;
  declare slug: string;
  declare name: string;
  declare nameNorm: CreationOptional<string>;
  declare reviewStatus: CreationOptional<NeighborhoodReviewStatus>;
  /** Barrio destino si este fue fusionado (alias para buscar por el nombre viejo). */
  declare aliasOfId: CreationOptional<string | null>;
  /** Tenant que lo propuso; nulo en los aprobados del seed. */
  declare createdByTenantId: CreationOptional<string | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): typeof NeighborhoodModel {
    return NeighborhoodModel.init(
      {
        id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
        localityId: { type: DataTypes.UUID, allowNull: false },
        slug: { type: DataTypes.TEXT, allowNull: false },
        name: { type: DataTypes.TEXT, allowNull: false },
        // Generada por la base: nunca se envia en INSERT/UPDATE.
        nameNorm: { type: DataTypes.TEXT, allowNull: true },
        reviewStatus: { type: DataTypes.TEXT, allowNull: false, defaultValue: "pending_review" },
        aliasOfId: { type: DataTypes.UUID, allowNull: true },
        createdByTenantId: { type: DataTypes.UUID, allowNull: true },
        createdAt: DataTypes.DATE,
        updatedAt: DataTypes.DATE,
      },
      {
        sequelize,
        tableName: "Neighborhood",
        modelName: "Neighborhood",
        freezeTableName: true,
      },
    );
  }
}
