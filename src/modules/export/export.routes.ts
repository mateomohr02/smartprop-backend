import { ExportRequestSchema, type ExportRequest } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import type { ExportStorage } from "../../integrations/export-storage/index.js";
import type { Clock } from "../../shared/clock/index.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { createExportService } from "./export.service.js";

export interface ExportModuleDeps {
  sequelize: Sequelize;
  clock: Clock;
  storage: ExportStorage;
}

/**
 * Exportacion de datos a pedido (M8-04, D24): rutas del backoffice, solo SUPERADMIN con 2FA (superficie `admin`: JWT de
 * audiencia admin + rol superadmin). La solicitud devuelve 202 (el archivo lo genera el worker); el estado y la descarga
 * solo traen metadatos y una URL firmada de 15 minutos: el superadmin no lee el contenido por API.
 */
export function registerExportRoutes(registry: RouteRegistry, deps: ExportModuleDeps): void {
  const service = createExportService(deps);
  const param = (req: { params: Record<string, unknown> }, name: string): string =>
    String(req.params[name]);

  registry
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/tenants/:id/export",
      surface: "admin",
      body: ExportRequestSchema,
      handler: catchAsync(async (req, res) => {
        const dto = await service.request(
          requireSession(res),
          param(req, "id"),
          req.body as ExportRequest,
        );
        sendResponse(res, 202, dto, "Exportacion solicitada");
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/tenants/:id/exports/:exportId",
      surface: "admin",
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await service.status(param(req, "id"), param(req, "exportId")));
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/tenants/:id/exports/:exportId/download",
      surface: "admin",
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.download(requireSession(res), param(req, "id"), param(req, "exportId")),
        );
      }),
    });
}
