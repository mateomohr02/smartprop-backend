import type { DayKey, PostStatus } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

/**
 * Metricas por nota (M7-02, P6): vistas, interacciones y compartidos YA RESUMIDOS en `MetricSummary` (el crudo no sale
 * del servidor; el resumen nocturno corta el dia en `Tenant.timezone`). SQL crudo con `tenantId = $1` explicito (el del
 * contexto, que pasa el servicio) ademas de RLS. Son AGREGADOS: sin datos personales ni hash del visitante. Los eventos
 * de nota no llevan geografia, asi que RT-12 (celdas con menos de 3 visitantes) no aplica: no hay cruces que ocultar.
 */

export interface PostMetricsRow {
  postId: string;
  status: PostStatus;
  title: string | null;
  views: number;
  interactions: number;
  shares: number;
}

export interface PostMetricsTotals {
  views: number;
  interactions: number;
  shares: number;
}

export function createPostMetricsRepository(sequelize: Sequelize) {
  const query = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  return {
    /**
     * Las notas publicadas (o con eventos en el rango) ordenadas por vistas, y el total de TODAS las notas del rango
     * (no solo de las listadas). Se pide una fila de mas que `limit` para saber si hubo mas.
     */
    async byPost(
      tenantId: string,
      from: DayKey,
      to: DayKey,
      limit: number,
    ): Promise<{ rows: PostMetricsRow[]; totals: PostMetricsTotals }> {
      const rows = await query<PostMetricsRow>(
        `WITH ev AS (
           SELECT "entityId" AS "postId",
                  COALESCE(sum("count") FILTER (WHERE "eventType" = 'post_view'), 0)::float8 AS "views",
                  COALESCE(sum("count") FILTER (WHERE "eventType" = 'post_interaction'), 0)::float8 AS "interactions",
                  COALESCE(sum("count") FILTER (WHERE "eventType" = 'post_share'), 0)::float8 AS "shares"
           FROM "MetricSummary"
           WHERE "tenantId" = $1::uuid AND "day" BETWEEN $2::date AND $3::date
             AND "eventType" IN ('post_view', 'post_interaction', 'post_share') AND "entityId" IS NOT NULL
           GROUP BY "entityId")
         SELECT p."id" AS "postId", p."status",
                (SELECT t."title" FROM "PostTranslation" t
                  WHERE t."postId" = p."id" AND t."tenantId" = p."tenantId"
                  ORDER BY (t."locale" = 'es') DESC, t."locale" LIMIT 1) AS "title",
                COALESCE(ev."views", 0) AS "views", COALESCE(ev."interactions", 0) AS "interactions",
                COALESCE(ev."shares", 0) AS "shares"
         FROM "Post" p LEFT JOIN ev ON ev."postId" = p."id"
         WHERE p."tenantId" = $1::uuid AND (p."status" = 'published' OR ev."postId" IS NOT NULL)
         ORDER BY COALESCE(ev."views", 0) DESC, COALESCE(ev."interactions", 0) DESC,
                  p."publishedAt" DESC NULLS LAST, p."id"
         LIMIT $4::integer`,
        [tenantId, from, to, limit + 1],
      );
      const totals = await query<PostMetricsTotals>(
        `SELECT COALESCE(sum(m."count") FILTER (WHERE m."eventType" = 'post_view'), 0)::float8 AS "views",
                COALESCE(sum(m."count") FILTER (WHERE m."eventType" = 'post_interaction'), 0)::float8 AS "interactions",
                COALESCE(sum(m."count") FILTER (WHERE m."eventType" = 'post_share'), 0)::float8 AS "shares"
         FROM "MetricSummary" m
         JOIN "Post" p ON p."id" = m."entityId" AND p."tenantId" = m."tenantId"
         WHERE m."tenantId" = $1::uuid AND m."day" BETWEEN $2::date AND $3::date
           AND m."eventType" IN ('post_view', 'post_interaction', 'post_share')`,
        [tenantId, from, to],
      );
      return { rows, totals: totals[0] ?? { views: 0, interactions: 0, shares: 0 } };
    },
  };
}

export type PostMetricsRepository = ReturnType<typeof createPostMetricsRepository>;
