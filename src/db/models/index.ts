import type { Sequelize } from "sequelize";
import { installTenantGuard } from "../tenant-guard.js";
import { AmenityModel } from "./amenity.model.js";
import { AuditLogModel } from "./audit-log.model.js";
import { CountryModel } from "./country.model.js";
import { DepartmentModel } from "./department.model.js";
import { ErrorLogModel } from "./error-log.model.js";
import { InvitationModel } from "./invitation.model.js";
import { LocalityModel } from "./locality.model.js";
import { LoginRateLimitModel } from "./login-rate-limit.model.js";
import { NeighborhoodModel } from "./neighborhood.model.js";
import { OutboxJobModel } from "./outbox-job.model.js";
import { PasswordResetTokenModel } from "./password-reset-token.model.js";
import { PropertyTypeModel } from "./property-type.model.js";
import { ProvinceModel } from "./province.model.js";
import { RefreshTokenModel } from "./refresh-token.model.js";
import { RoomTypeModel } from "./room-type.model.js";
import { TenantModel } from "./tenant.model.js";
import { UserModel } from "./user.model.js";

export {
  AmenityModel,
  AuditLogModel,
  CountryModel,
  DepartmentModel,
  ErrorLogModel,
  InvitationModel,
  LocalityModel,
  LoginRateLimitModel,
  NeighborhoodModel,
  OutboxJobModel,
  PasswordResetTokenModel,
  PropertyTypeModel,
  ProvinceModel,
  RefreshTokenModel,
  RoomTypeModel,
  TenantModel,
  UserModel,
};

/** Registra todos los modelos en la instancia de Sequelize e instala el guard del ORM. */
export function initModels(sequelize: Sequelize) {
  const models = {
    TenantModel,
    UserModel,
    RefreshTokenModel,
    InvitationModel,
    PasswordResetTokenModel,
    LoginRateLimitModel,
    AuditLogModel,
    ErrorLogModel,
    OutboxJobModel,
    // Catalogos globales (D9): sin tenantId, con RLS propia (ver tenant-models.ts y la migracion 013).
    CountryModel,
    ProvinceModel,
    DepartmentModel,
    LocalityModel,
    NeighborhoodModel,
    PropertyTypeModel,
    AmenityModel,
    RoomTypeModel,
  };
  for (const model of Object.values(models)) model.initModel(sequelize);
  // Guard del ORM (D18, capa 3): falla cerrado si una consulta no lleva tenantId. Siempre activo.
  installTenantGuard(Object.values(models));
  return models;
}

export type Models = ReturnType<typeof initModels>;
