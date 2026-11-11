import type { SessionDto, UserDto } from "@smartprop/shared";
import type { TenantModel } from "../../db/models/tenant.model.js";
import type { UserModel } from "../../db/models/user.model.js";

/** Usuario tal como sale de la API (whitelist: nunca hash ni secreto TOTP). */
export function toUserDto(user: UserModel): UserDto {
  return {
    id: user.id,
    tenantId: user.tenantId,
    role: user.role,
    email: user.email,
    name: user.name,
    isActive: user.isActive,
  };
}

export function toSessionDto(user: UserModel, tenant: TenantModel | null): SessionDto {
  return {
    user: toUserDto(user),
    tenant: tenant
      ? { id: tenant.id, slug: tenant.slug, timezone: tenant.timezone, status: tenant.status }
      : null,
    role: user.role,
  };
}
