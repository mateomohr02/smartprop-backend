import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import type { Logger } from "pino";
import type { Env } from "./config/env.js";
import { createHealthRouter } from "./modules/health/health.router.js";
import { createHealthService, type HealthCheck } from "./modules/health/health.service.js";
import { normalizeRoute } from "./shared/errorlog/fingerprint.js";
import type { ErrorRecorder } from "./shared/errorlog/errorlog.service.js";
import { createErrorHandler, notFoundHandler } from "./shared/middlewares/errorHandler.js";

export interface AppDeps {
  env: Pick<Env, "NODE_ENV" | "CORS_ORIGINS">;
  logger: Logger;
  healthChecks?: HealthCheck[];
  /** Registro nativo de errores 5xx (ErrorLog). Opcional: sin el, solo se loguea tipo y ruta. */
  errorLog?: ErrorRecorder;
  /** Punto de extension para montar routers adicionales (y rutas de prueba) antes del 404. */
  registerRoutes?: (app: Express) => void;
}

/** Construye la app sin escuchar en un puerto (para Supertest). */
export function createApp({
  env,
  logger,
  healthChecks = [],
  errorLog,
  registerRoutes,
}: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");

  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGINS, credentials: true }));
  // Log de acceso sin datos personales: sin headers, body, query ni IP.
  app.use(
    pinoHttp({
      logger,
      serializers: {
        req: (req: { method: string; url: string }) => ({
          method: req.method,
          // Sin query y con los segmentos que parecen IDs, emails o tokens reemplazados por :id.
          url: normalizeRoute(req.url),
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
    }),
  );
  app.use(express.json({ limit: "100kb" }));

  app.use("/health", createHealthRouter(createHealthService({ checks: healthChecks })));

  registerRoutes?.(app);

  app.use(notFoundHandler);
  app.use(createErrorHandler({ nodeEnv: env.NODE_ENV, errorLog }));

  return app;
}
