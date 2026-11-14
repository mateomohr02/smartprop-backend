import { randomBytes } from "node:crypto";
import type { Express } from "express";
import { pino } from "pino";
import request from "supertest";
import { createApp } from "../src/app.js";
import type { MetricsConfig } from "../src/modules/metrics/metrics.config.js";
import { createRouteRegistry } from "../src/shared/http/route-registry.js";
import { SITE_HEADERS, signSiteRequest } from "../src/shared/middlewares/validateSiteSignature.js";
import { PANEL_ORIGIN, startAuthHarness, type AuthHarness } from "./auth-harness.js";

export type TenantKey = "a" | "b";

export const HUMAN_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
export const BOT_UA = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
/** IP de documentacion (RFC 5737): si aparece en algun lado, la ingesta la guardo. */
export const VISITOR_IP = "203.0.113.77";

export interface PostOptions {
  tenant?: TenantKey;
  /** Tenant que el request DECLARA en el header (por defecto, el de la clave con que se firma). */
  declare?: string;
  signWith?: TenantKey | "none";
  /** `null` = sin el header de IP. */
  clientIp?: string | null;
  /** Solo la ruta de busquedas lo manda. */
  userAgent?: string;
}

export interface MetricsWorld {
  h: AuthHarness;
  app: Express;
  /** Lineas que el logger de la API escribio (JSON) durante la corrida: para probar que no hay IP ni user-agent. */
  logs: string[];
  tenantId: Record<TenantKey, string>;
  /** POST firmado como lo haria el servidor del sitio. */
  post(path: string, body: unknown, options?: PostOptions): request.Test;
  /** Lote de eventos del beacon con el contexto que agrega el servidor del sitio. */
  postEvents(events: unknown[], options?: PostOptions & { userAgent?: string }): request.Test;
  /** Vacia los datos de metricas de ambos tenants (y el log capturado) entre pruebas. */
  clearMetrics(): Promise<void>;
  close(): Promise<void>;
}

export async function startMetricsWorld(
  options: { metrics?: Partial<MetricsConfig> } = {},
): Promise<MetricsWorld> {
  const h = await startAuthHarness({ metricPartitions: { from: "2026-11-10", to: "2026-11-13" } });
  const { migrator, cipher, clock } = h;
  const siteKeys: Record<TenantKey, string> = { a: "", b: "" };
  const tenantId: Record<TenantKey, string> = { a: h.seed.a.id, b: h.seed.b.id };
  const logs: string[] = [];
  const logger = pino(
    { level: "trace" },
    {
      write(line: string) {
        logs.push(line);
      },
    },
  );
  const app = createApp({
    env: { NODE_ENV: "test", CORS_ORIGINS: [PANEL_ORIGIN] },
    logger,
    clock,
    registry: createRouteRegistry(),
    rateLimiter: h.limiter,
    security: {
      sequelize: h.sequelize,
      jwt: h.jwt,
      challenge: h.challenge,
      cipher,
      rateLimitSalt: randomBytes(24).toString("hex"),
      auth: { bcryptCost: 4, forgotMinDurationMs: 0, allowedOrigins: [PANEL_ORIGIN] },
      metrics: {
        visitorSaltSecret: randomBytes(32).toString("hex"),
        ...(options.metrics ? { config: options.metrics } : {}),
      },
    },
  });

  const setKeys = async (): Promise<void> => {
    await migrator.query("BEGIN");
    try {
      await migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      for (const key of ["a", "b"] as const) {
        siteKeys[key] = randomBytes(24).toString("hex");
        await migrator.query(`UPDATE "Tenant" SET "siteApiKeyEnc" = $1 WHERE "id" = $2`, [
          cipher.encrypt(siteKeys[key], tenantId[key]),
          tenantId[key],
        ]);
      }
      await migrator.query("COMMIT");
    } catch (error) {
      await migrator.query("ROLLBACK");
      throw error;
    }
  };
  await setKeys();

  const post: MetricsWorld["post"] = (path, body, opts = {}) => {
    const tenant = opts.tenant ?? "a";
    const declared = opts.declare ?? tenantId[tenant];
    const signWith = opts.signWith ?? tenant;
    const key = signWith === "none" ? randomBytes(24).toString("hex") : siteKeys[signWith];
    const timestamp = Math.floor(clock.now().getTime() / 1000);
    const nonce = randomBytes(16).toString("hex");
    const rawBody = JSON.stringify(body);
    const clientIp = opts.clientIp === undefined ? VISITOR_IP : (opts.clientIp ?? undefined);
    let req = request(app)
      .post(path)
      .set("Content-Type", "application/json")
      .set(SITE_HEADERS.tenantId, declared)
      .set(SITE_HEADERS.timestamp, String(timestamp))
      .set(SITE_HEADERS.nonce, nonce)
      .set(
        SITE_HEADERS.signature,
        signSiteRequest(key, {
          method: "POST",
          url: path,
          timestamp,
          nonce,
          tenantId: declared,
          body: rawBody,
          clientIp,
          userAgent: opts.userAgent,
        }),
      );
    if (clientIp !== undefined) req = req.set(SITE_HEADERS.clientIp, clientIp);
    if (opts.userAgent !== undefined) req = req.set(SITE_HEADERS.userAgent, opts.userAgent);
    return req.send(rawBody);
  };

  return {
    h,
    app,
    logs,
    tenantId,
    post,
    postEvents(events, opts = {}) {
      return post(
        "/api/v1/public/events",
        { events, context: { userAgent: opts.userAgent ?? HUMAN_UA, country: "AR", region: "S" } },
        // El user-agent del beacon va en el cuerpo, no en el header firmado.
        { ...opts, userAgent: undefined },
      );
    },
    async clearMetrics() {
      await migrator.query(`TRUNCATE "MetricEvent", "MetricRejection", "SearchEvent"`);
      logs.length = 0;
    },
    close: () => h.close(),
  };
}
