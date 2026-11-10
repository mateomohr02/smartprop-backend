import { Router } from "express";
import { AppError } from "../../shared/errors/AppError.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import type { createHealthService } from "./health.service.js";

export function createHealthRouter(service: ReturnType<typeof createHealthService>): Router {
  const router = Router();

  router.get(
    "/",
    catchAsync(async (_req, res) => {
      const health = await service.getHealth();
      if (!health) throw new AppError("Servicio no disponible", 503);
      return sendResponse(res, 200, health);
    }),
  );

  return router;
}
