import {
  MetricsRangeDtoSchema,
  MetricsRangeSchema,
  PostStatusSchema,
  apiSuccessSchema,
  type MetricsRange,
  type MetricsRangeDto,
} from "@smartprop/shared";
import type { Response } from "express";
import type { Sequelize } from "sequelize";
import { z } from "zod";
import { createPostMetricsRepository } from "../../db/repositories/post-metrics.repository.js";
import type { PostMetricsRepository } from "../../db/repositories/post-metrics.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { sessionRateLimits } from "../catalog/catalog.http.js";
import { loadTenantInfo } from "../listing/listing.loaders.js";
import {
  METRICS_READ_SCOPES,
  resolveMetricsConfig,
  type MetricsConfig,
} from "../metrics/metrics.config.js";
import {
  createOpenWindowsResolver,
  type OpenWindowsResolver,
} from "../metrics/metrics.open-windows.js";
import { rangeQuery } from "../metrics/metrics.panel.routes.js";
import { resolveBlogConfig, type BlogConfig } from "./blog.config.js";

const count = z.number().int().min(0);

/**
 * `GET /metrics/posts` (P6, D3: "visualizaciones, interacciones y compartidos por nota"). DTO LOCAL del modulo hasta que
 * `packages/shared` lo defina (pedido para contracts en el reporte de M7-02): AGREGADOS sin datos personales ni hash del
 * visitante. Tiempo real: los dias sin resumir (el dia en curso) se agregan en vivo del crudo con la regla del resumen.
 */
export const PostMetricsRowDtoSchema = z.object({
  postId: z.uuid(),
  /** Titulo del idioma principal (o el primero que exista); `null` si la nota ya no tiene traducciones. */
  title: z.string().nullable(),
  status: PostStatusSchema,
  views: count,
  /** Clicks en tarjetas de publicaciones y CTAs de la nota (`post_interaction`). */
  interactions: count,
  shares: count,
});
export type PostMetricsRowDto = z.infer<typeof PostMetricsRowDtoSchema>;

export const PostMetricsDtoSchema = z.object({
  range: MetricsRangeDtoSchema,
  /** Total de TODAS las notas del rango (no solo de las filas listadas). */
  totals: z.object({ views: count, interactions: count, shares: count }),
  /** Notas publicadas (o con eventos en el rango), de mas a menos vistas. */
  items: z.array(PostMetricsRowDtoSchema),
  /** Hay mas notas que las listadas (se muestran las de mas vistas). */
  hasMore: z.boolean(),
});
export type PostMetricsDto = z.infer<typeof PostMetricsDtoSchema>;
export const PostMetricsResponseSchema = apiSuccessSchema(PostMetricsDtoSchema);

export interface PostMetricsServiceDeps {
  repository: PostMetricsRepository;
  maxRows: number;
  /** Dias del rango sin resumir (tiempo real). */
  openWindows: OpenWindowsResolver;
}

export function createPostMetricsService({
  repository,
  maxRows,
  openWindows,
}: PostMetricsServiceDeps) {
  return {
    /**
     * Metricas por nota en un rango de dias del calendario de `Tenant.timezone`. El tenant sale del contexto. Los eventos
     * de nota no llevan geografia, asi que RT-12 (celdas con menos de 3 visitantes) no aplica: no hay cruces que ocultar.
     */
    async byPost(query: MetricsRange): Promise<PostMetricsDto> {
      const tenantId = requireTenantId();
      const { timezone } = await loadTenantInfo();
      const live = await openWindows(tenantId, query, timezone);
      const { rows, totals } = await repository.byPost(
        tenantId,
        query.from,
        query.to,
        maxRows,
        live.windows,
      );
      const range: MetricsRangeDto = {
        from: query.from,
        to: query.to,
        granularity: "day",
        timezone,
        ...(live.truncated ? { hasPendingDays: true } : {}),
      };
      return {
        range,
        totals,
        items: rows.slice(0, maxRows).map((row) => ({
          postId: row.postId,
          title: row.title,
          status: row.status,
          views: row.views,
          interactions: row.interactions,
          shares: row.shares,
        })),
        hasMore: rows.length > maxRows,
      };
    },
  };
}

export interface BlogMetricsRoutesDeps {
  sequelize: Sequelize;
  clock: Clock;
  limiter: RateLimiter;
  config?: Partial<MetricsConfig> | undefined;
  blog?: Partial<BlogConfig> | undefined;
}

const MINUTE_MS = 60_000;

/**
 * `GET /metrics/posts`: todos los roles del tenant (D10), sin feature de plan propia (las metricas generales, incluido el
 * blog, estan en todos los planes: D5) y con el mismo limite de lecturas que el resto de las metricas. Acepta `from`/`to`
 * o `preset` como las demas rutas de metricas.
 */
export function registerBlogMetricsRoutes(
  registry: RouteRegistry,
  deps: BlogMetricsRoutesDeps,
): void {
  const metrics = resolveMetricsConfig(deps.config);
  const service = createPostMetricsService({
    repository: createPostMetricsRepository(deps.sequelize),
    maxRows: resolveBlogConfig(deps.blog).metricsMaxRows,
    openWindows: createOpenWindowsResolver({ sequelize: deps.sequelize, clock: deps.clock }),
  });
  const readLimits = sessionRateLimits(
    deps.limiter,
    {
      tenant: {
        scope: METRICS_READ_SCOPES.tenant,
        limit: metrics.readPerTenantPerMinute,
        windowMs: MINUTE_MS,
      },
      user: {
        scope: METRICS_READ_SCOPES.user,
        limit: metrics.readPerUserPerMinute,
        windowMs: MINUTE_MS,
      },
    },
    true,
  );
  registry.defineRoute({
    method: "get",
    path: "/api/v1/metrics/posts",
    surface: "panel",
    lists: "Post",
    middlewares: [...readLimits, rangeQuery(MetricsRangeSchema, deps.clock)],
    handler: catchAsync(async (_req, res: Response) => {
      sendResponse(res, 200, await service.byPost(res.locals.query as MetricsRange));
    }),
  });
}
