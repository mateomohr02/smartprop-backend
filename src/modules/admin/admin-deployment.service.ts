import type { DeploymentDto, DeploymentListDto, DeploymentListQuery } from "@smartprop/shared";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { AdminDeploymentRepository } from "../../db/repositories/admin-deployment.repository.js";
import { notFound } from "../../shared/http/errors.js";
import { toDeploymentDto } from "./admin.mapper.js";

/**
 * Despliegues para el backoffice (L10; M9-02): SOLO lectura (lista y ultimo por tenant). Los escribe el script de
 * platform con el rol de migraciones: la API no tiene endpoints de CI.
 */
export function createAdminDeploymentService(repository: AdminDeploymentRepository) {
  return {
    async list(query: DeploymentListQuery): Promise<DeploymentListDto> {
      const { rows, total } = await repository.list(query, {
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      return {
        items: rows.map(toDeploymentDto),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      };
    },

    /** Ultimo despliegue del tenant, o `null` si nunca se desplego. Tenant inexistente: 404. */
    async latestForTenant(tenantId: string): Promise<DeploymentDto | null> {
      if ((await TenantModel.count({ where: { id: tenantId } })) === 0) throw notFound();
      const row = await repository.latestForTenant(tenantId);
      return row ? toDeploymentDto(row) : null;
    },
  };
}

export type AdminDeploymentService = ReturnType<typeof createAdminDeploymentService>;
