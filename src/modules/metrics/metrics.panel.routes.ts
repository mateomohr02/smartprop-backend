import {
  METRICS_FEATURES,
  MetricsListingQuerySchema,
  MetricsPresetSchema,
  MetricsRangeQuerySchema,
  MetricsRangeSchema,
  MetricsTrafficQuerySchema,
  UtmLinkRequestSchema,
  UnmetDemandQuerySchema,
  resolveMetricsPreset,
  toDayKey,
  type MetricsRange,
  type MetricsRangeQuery,
  type MetricsTrafficQuery,
  type UtmLinkRequest,
  type UnmetDemandQuery,
} from "@smartprop/shared";
import type { RequestHandler, Response } from "express";
import type { Sequelize } from "sequelize";
import type { z } from "zod";
import { createMetricQueryRepository } from "../../db/repositories/metric-query.repository.js";
import { createMetricSummaryRepository } from "../../db/repositories/metric-summary.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { validationError } from "../../shared/http/errors.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import type { FeatureGate } from "../../shared/middlewares/validateSubscription.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { sessionRateLimits } from "../catalog/catalog.http.js";
import { loadTenantInfo } from "../listing/listing.loaders.js";
import { METRICS_READ_SCOPES, resolveMetricsConfig, type MetricsConfig } from "./metrics.config.js";
import { createOpenWindowsResolver } from "./metrics.open-windows.js";
import { createMetricsPanelService } from "./metrics.panel.service.js";
import { createMetricSummaryService } from "./metrics.summary.service.js";
import { createUtmLinkService } from "./metrics.utm-link.js";

export interface MetricsPanelRoutesDeps {
  /** Conexion del rol `app` (las consultas corren en la transaccion del contexto del request). */
  sequelize: Sequelize;
  clock: Clock;
  limiter: RateLimiter;
  /** Planes del tenant: `metrics.segmented`, `metrics.funnel` y `search.unmet.full` (falla cerrado hasta M8). */
  featureGate: FeatureGate;
  config?: Partial<MetricsConfig> | undefined;
}

const MINUTE_MS = 60_000;

/**
 * Valida la query de una ruta de metricas con el schema de `packages/shared` y deja el resultado en `res.locals.query`.
 * Acepta ademas `?preset=last_7_days|last_30_days|last_90_days` EN LUGAR de `from`/`to`: el rango se resuelve aca con la
 * zona horaria del tenant y el reloj inyectado (el dia de "hoy" depende de la zona). Mandar `preset` y `from`/`to` a la
 * vez es un 422: no hay un rango "ganador" implicito.
 */
export function rangeQuery(schema: z.ZodType, clock: Clock): RequestHandler {
  return catchAsync(async (req, res, next) => {
    const raw: Record<string, unknown> = { ...req.query };
    if (raw.preset !== undefined) {
      if (raw.from !== undefined || raw.to !== undefined) {
        throw validationError([
          { field: "preset", message: "Use un período predefinido o fechas, no ambos" },
        ]);
      }
      const preset = MetricsPresetSchema.safeParse(raw.preset);
      if (!preset.success) {
        throw validationError([{ field: "preset", message: "El período no es válido" }]);
      }
      const { timezone } = await loadTenantInfo();
      const range = resolveMetricsPreset(preset.data, toDayKey(clock.now(), timezone));
      raw.from = range.from;
      raw.to = range.to;
      delete raw.preset;
    }
    const result = schema.safeParse(raw);
    if (!result.success) {
      throw validationError(
        result.error.issues.map((issue) => ({
          field: issue.path.join("."),
          message: issue.message,
        })),
      );
    }
    res.locals.query = result.data;
    next();
  });
}

/**
 * Metricas del panel (P1, P6; L06, D3, D5, D10). Superficie `panel` (sesion): todos los roles del tenant (D10). El tenant
 * sale de la sesion; una publicacion de otro tenant es 404. El plan se exige con `requireFeature` donde la seccion entera
 * es de pago (`traffic`, `funnel`) y se aplica DENTRO del servicio donde el plan solo recorta el resultado (`leads`,
 * `searches/unmet`). Lecturas con rate limit por tenant y por usuario de la sesion (consultas de agregacion).
 */
export function registerMetricsPanelRoutes(
  registry: RouteRegistry,
  deps: MetricsPanelRoutesDeps,
): void {
  const config = resolveMetricsConfig(deps.config);
  const service = createMetricsPanelService({
    repository: createMetricQueryRepository(deps.sequelize),
    clock: deps.clock,
    gate: deps.featureGate,
    // La MISMA agregacion de busquedas del resumen nocturno, para los dias que todavia no se resumieron (tiempo real).
    summary: createMetricSummaryService({
      repository: createMetricSummaryRepository(deps.sequelize),
    }),
    openWindows: createOpenWindowsResolver({ sequelize: deps.sequelize, clock: deps.clock }),
  });
  const utmLinks = createUtmLinkService();
  const readLimits = sessionRateLimits(
    deps.limiter,
    {
      tenant: {
        scope: METRICS_READ_SCOPES.tenant,
        limit: config.readPerTenantPerMinute,
        windowMs: MINUTE_MS,
      },
      user: {
        scope: METRICS_READ_SCOPES.user,
        limit: config.readPerUserPerMinute,
        windowMs: MINUTE_MS,
      },
    },
    true,
  );
  const query = <T>(res: Response): T => res.locals.query as T;

  registry
    .defineRoute({
      method: "get",
      path: "/api/v1/metrics/overview",
      surface: "panel",
      middlewares: [...readLimits, rangeQuery(MetricsRangeQuerySchema, deps.clock)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(
          res,
          200,
          await service.overview(requireSession(res), query<MetricsRangeQuery>(res)),
        );
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/metrics/traffic",
      surface: "panel",
      feature: METRICS_FEATURES.traffic,
      middlewares: [...readLimits, rangeQuery(MetricsTrafficQuerySchema, deps.clock)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.traffic(query<MetricsTrafficQuery>(res)));
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/metrics/listings/:id/funnel",
      surface: "panel",
      resource: { param: "id", model: "Listing" },
      feature: METRICS_FEATURES.funnel,
      middlewares: [...readLimits, rangeQuery(MetricsRangeSchema, deps.clock)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.listingFunnel(String(req.params.id), query<MetricsRange>(res)),
        );
      }),
    })
    .defineRoute({
      // D34: ficha de la propiedad. Todos los roles (D10) y sin feature de plan, como `overview`.
      method: "get",
      path: "/api/v1/metrics/listings/:id",
      surface: "panel",
      resource: { param: "id", model: "Listing" },
      middlewares: [...readLimits, rangeQuery(MetricsListingQuerySchema, deps.clock)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.listingMetrics(
            requireSession(res),
            String(req.params.id),
            query<MetricsRangeQuery>(res),
          ),
        );
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/metrics/leads",
      surface: "panel",
      middlewares: [...readLimits, rangeQuery(MetricsRangeQuerySchema, deps.clock)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(
          res,
          200,
          await service.leads(requireSession(res), query<MetricsRangeQuery>(res)),
        );
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/metrics/searches/unmet",
      surface: "panel",
      middlewares: [...readLimits, rangeQuery(UnmetDemandQuerySchema, deps.clock)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(
          res,
          200,
          await service.unmet(requireSession(res), query<UnmetDemandQuery>(res)),
        );
      }),
    })
    .defineRoute({
      // Generador de links con UTM (P7, UC-10): todos los roles; solo lectura (sin efectos secundarios).
      method: "post",
      path: "/api/v1/utm-links",
      surface: "panel",
      body: UtmLinkRequestSchema,
      middlewares: readLimits,
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await utmLinks.build(req.body as UtmLinkRequest));
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/metrics/rejections",
      surface: "panel",
      middlewares: [...readLimits, rangeQuery(MetricsRangeSchema, deps.clock)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.rejections(query<MetricsRange>(res)));
      }),
    });
}
