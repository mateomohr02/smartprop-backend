import type { Sequelize } from "sequelize";
import { installTenantGuard } from "../tenant-guard.js";
import { AuditLogModel } from "./audit-log.model.js";
import { ErrorLogModel } from "./error-log.model.js";
import { InvitationModel } from "./invitation.model.js";
import { LoginRateLimitModel } from "./login-rate-limit.model.js";
import { OutboxJobModel } from "./outbox-job.model.js";
import { PasswordResetTokenModel } from "./password-reset-token.model.js";
import { RefreshTokenModel } from "./refresh-token.model.js";
import { TenantModel } from "./tenant.model.js";
import { UserModel } from "./user.model.js";

export {
  AuditLogModel,
  ErrorLogModel,
  InvitationModel,
  LoginRateLimitModel,
  OutboxJobModel,
  PasswordResetTokenModel,
  RefreshTokenModel,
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
  };
  for (const model of Object.values(models)) model.initModel(sequelize);
  // Guard del ORM (D18, capa 3): falla cerrado si una consulta no lleva tenantId. Siempre activo.
  installTenantGuard(Object.values(models));
  return models;
}

export type Models = ReturnType<typeof initModels>;
