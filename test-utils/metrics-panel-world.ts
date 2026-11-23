import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import type { SecurityDeps } from "../src/app.js";
import type { MetricsConfig } from "../src/modules/metrics/metrics.config.js";
import {
  summarizeMetrics,
  type SummarizeMetricsSummary,
} from "../src/worker/jobs/summarize-metrics.js";
import { SITE_HEADERS, signSiteRequest } from "../src/shared/middlewares/validateSiteSignature.js";
import { startAuthHarness, type AuthHarness } from "./auth-harness.js";
import { HUMAN_UA } from "./metrics-world.js";
import {
  prepareInventoryWorld,
  type InventoryWorld,
  type TenantKey,
  type UserKey,
} from "./inventory-fixtures.js";

/**
 * Mundo de las pruebas del resumen y del panel de metricas (M6-03): dos tenants (A y B) con usuarios de cada rol sobre
 * el harness de auth, con el cableado de produccion de los modulos `metrics` (panel) y un `FeatureGate` FALSO que las
 * pruebas abren o cierran (`features`). Los eventos crudos y las busquedas los siembra el rol `migrator` (con la hora
 * exacta que la prueba necesita); el resumen lo corre el job real (`summarizeMetrics`) con el reloj falso.
 */

export interface RawEventInput {
  eventType?: string;
  pageType?: string | null;
  section?: string | null;
  listingId?: string | null;
  postId?: string | null;
  /** D33: solo `page_view`. Ausente o `null` = entrada (como los eventos anteriores a D33). */
  entry?: boolean | null;
  channel?: string | null;
  platform?: string | null;
  campaign?: string | null;
  device?: string;
  locale?: string;
  country?: string | null;
  region?: string | null;
  /** Etiqueta del visitante: se hashea (no hay IP ni user-agent en ningun lado). */
  visitor?: string;
}

export interface RawSearchInput {
  operation?: string | null;
  propertyType?: string | null;
  locality?: string | null;
  neighborhood?: string | null;
  currency?: string | null;
  priceMin?: number | null;
  priceMax?: number | null;
  bedrooms?: number | null;
  resultCount?: number;
  visitor?: string;
}

export interface MetricsPanelWorld {
  readonly h: AuthHarness;
  readonly w: InventoryWorld;
  readonly app: Express;
  /** Features habilitadas del plan de prueba (las del `FeatureGate` falso): se agregan o quitan por prueba. */
  readonly features: Set<string>;
  readonly tenantId: Record<TenantKey, string>;
  q<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  get(user: UserKey, url: string): request.Test;
  /** Cambia la zona horaria del tenant (como el backoffice). */
  setTimezone(tenant: TenantKey, timezone: string): Promise<void>;
  /** Cambia el estado del tenant (como el backoffice). */
  setStatus(tenant: TenantKey, status: string): Promise<void>;
  event(tenant: TenantKey, at: string, input?: RawEventInput): Promise<void>;
  /** Ingesta REAL (`POST /public/events`, firmado con la clave del sitio del tenant) con el reloj del mundo. */
  ingest(tenant: TenantKey, events: unknown[], clientIp?: string): request.Test;
  search(tenant: TenantKey, at: string, input?: RawSearchInput): Promise<void>;
  /** Corre el job nocturno real con el reloj en `at` (opcionalmente solo para `tenants`). */
  summarize(at: string, tenants?: readonly TenantKey[]): Promise<SummarizeMetricsSummary>;
  /** Borra las metricas de ambos tenants (y los marcadores y resumenes). */
  clearMetrics(): Promise<void>;
  close(): Promise<void>;
}

const hashOf = (label: string): string => createHash("sha256").update(label).digest("hex");

export async function startMetricsPanelWorld(options: {
  /** Particiones diarias de `MetricEvent` que las pruebas necesitan (UTC, inclusive). */
  partitions: { from: string; to: string };
  metrics?: Partial<MetricsConfig>;
  security?: Partial<SecurityDeps>;
}): Promise<MetricsPanelWorld> {
  const h = await startAuthHarness({ metricPartitions: options.partitions });
  const features = new Set<string>();
  const { app } = h.build({}, undefined, {
    metrics: { ...(options.metrics ? { config: options.metrics } : {}) },
    featureGate: { isEnabled: ({ feature }) => Promise.resolve(features.has(feature)) },
    ...options.security,
  });
  let w!: InventoryWorld;
  const tenantId: Record<TenantKey, string> = { a: "", b: "" };

  const siteKeys: Record<TenantKey, string> = { a: "", b: "" };
  const prepare = async (): Promise<void> => {
    w = await prepareInventoryWorld(h);
    tenantId.a = h.seed.a.id;
    tenantId.b = h.seed.b.id;
    // Claves del sitio para poder ingerir como lo hace el servidor del sitio (firma HMAC).
    await h.migrator.query("BEGIN");
    try {
      await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      for (const key of ["a", "b"] as const) {
        siteKeys[key] = randomBytes(24).toString("hex");
        await h.migrator.query(`UPDATE "Tenant" SET "siteApiKeyEnc" = $1 WHERE "id" = $2`, [
          h.cipher.encrypt(siteKeys[key], tenantId[key]),
          tenantId[key],
        ]);
      }
      await h.migrator.query("COMMIT");
    } catch (error) {
      await h.migrator.query("ROLLBACK");
      throw error;
    }
    // La siembra deja un evento, un rechazo y una busqueda de ejemplo por tenant: estas pruebas cuentan lo suyo.
    await clear();
  };
  const clear = async (): Promise<void> => {
    await h.migrator.query(
      `DELETE FROM "MetricEvent"; DELETE FROM "SearchEvent"; DELETE FROM "MetricRejection";
       DELETE FROM "MetricSummary"; DELETE FROM "SearchSummary"; DELETE FROM "MetricSummaryDay";
       DELETE FROM "ListingImpressionDay";`,
    );
  };
  await prepare();

  /** UPDATE de `Tenant` con el rol del backoffice (el trigger solo deja al superadmin tocar estas columnas). */
  const asSuperadmin = async (
    assignment: string,
    tenant: TenantKey,
    value: string,
  ): Promise<void> => {
    await h.migrator.query("BEGIN");
    try {
      await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await h.migrator.query(`UPDATE "Tenant" SET ${assignment} WHERE "id" = $1`, [
        tenantId[tenant],
        value,
      ]);
      await h.migrator.query("COMMIT");
    } catch (error) {
      await h.migrator.query("ROLLBACK");
      throw error;
    }
  };

  const q = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> => (await h.migrator.query(sql, params)).rows as T[];

  const world: MetricsPanelWorld = {
    h,
    get w() {
      return w;
    },
    app,
    features,
    tenantId,
    q,
    get: (user, url) => request(app).get(url).set(w.as(user)),
    setTimezone: (tenant, timezone) => asSuperadmin(`"timezone" = $2`, tenant, timezone),
    setStatus: (tenant, status) => asSuperadmin(`"status" = $2`, tenant, status),
    async event(tenant, at, input = {}) {
      const eventType = input.eventType ?? "page_view";
      await q(
        `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","pageType","section","listingId","postId","channel",
           "platform","campaign","device","locale","country","region","visitorDayHash","occurredAt","entry")
         VALUES ($1,$2,($3::timestamptz AT TIME ZONE 'UTC')::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$3::timestamptz,$17)`,
        [
          randomUUID(),
          tenantId[tenant],
          at,
          eventType,
          input.pageType === undefined ? "home" : input.pageType,
          input.section ?? (eventType === "section_view" ? "hero" : null),
          input.listingId ?? null,
          input.postId ?? null,
          input.channel ?? null,
          input.platform ?? null,
          input.campaign ?? null,
          input.device ?? "mobile",
          input.locale ?? "es",
          input.country === undefined ? "AR" : input.country,
          input.region === undefined ? "S" : input.region,
          hashOf(input.visitor ?? "visitante-1"),
          input.entry ?? null,
        ],
      );
    },
    async search(tenant, at, input = {}) {
      await q(
        `INSERT INTO "SearchEvent" ("tenantId","day","occurredAt","visitorDayHash","filtersKey","locale","operation",
           "propertyType","locality","neighborhood","currency","priceMin","priceMax","bedrooms","resultCount")
         VALUES ($1,($2::timestamptz AT TIME ZONE 'UTC')::date,$2::timestamptz,$3,$4,'es',$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          tenantId[tenant],
          at,
          hashOf(input.visitor ?? "visitante-1"),
          randomUUID(),
          input.operation === undefined ? "sale" : input.operation,
          input.propertyType ?? null,
          input.locality ?? null,
          input.neighborhood ?? null,
          input.currency ?? null,
          input.priceMin ?? null,
          input.priceMax ?? null,
          input.bedrooms ?? null,
          input.resultCount ?? 0,
        ],
      );
    },
    ingest(tenant, events, clientIp = "203.0.113.10") {
      const path = "/api/v1/public/events";
      const body = JSON.stringify({
        events,
        context: { userAgent: HUMAN_UA, country: "AR", region: "S" },
      });
      const timestamp = Math.floor(h.clock.now().getTime() / 1000);
      const nonce = randomBytes(16).toString("hex");
      return request(app)
        .post(path)
        .set("Content-Type", "application/json")
        .set(SITE_HEADERS.tenantId, tenantId[tenant])
        .set(SITE_HEADERS.timestamp, String(timestamp))
        .set(SITE_HEADERS.nonce, nonce)
        .set(SITE_HEADERS.clientIp, clientIp)
        .set(
          SITE_HEADERS.signature,
          signSiteRequest(siteKeys[tenant], {
            method: "POST",
            url: path,
            timestamp,
            nonce,
            tenantId: tenantId[tenant],
            body,
            clientIp,
            userAgent: undefined,
          }),
        )
        .send(body);
    },
    summarize(at, tenants) {
      h.clock.set(at);
      return summarizeMetrics(
        { sequelize: h.sequelize },
        h.clock,
        tenants ? { tenantIds: tenants.map((key) => tenantId[key]) } : {},
      );
    },
    async clearMetrics() {
      await clear();
    },
    close: () => h.close(),
  };
  return world;
}
