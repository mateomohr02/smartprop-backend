import { AppError } from "../../shared/errors/AppError.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import type { createHealthService } from "./health.service.js";

/** `GET /health`: superficie `internal` (sin tenant ni sesion); lo consulta Railway y el monitoreo. */
export function registerHealthRoutes(
  registry: RouteRegistry,
  service: ReturnType<typeof createHealthService>,
): void {
  registry.defineRoute({
    method: "get",
    path: "/health",
    surface: "internal",
    handler: catchAsync(async (_req, res) => {
      const health = await service.getHealth();
      if (!health) throw new AppError("Servicio no disponible", 503);
      return sendResponse(res, 200, health);
    }),
  });
}
