import { randomBytes } from "node:crypto";
import { FEATURE_KEYS, type FeatureKey } from "@smartprop/shared";
import type { Express } from "express";
import request from "supertest";
import { SITE_HEADERS, signSiteRequest } from "../src/shared/middlewares/index.js";
import { startAuthHarness, type AuthHarness } from "./auth-harness.js";
import {
  prepareInventoryWorld,
  type InventoryWorld,
  type TenantKey,
  type UserKey,
} from "./inventory-fixtures.js";

/**
 * Mundo de las pruebas del blog (M7-02): dos tenants (A: es + pt, B: solo es) sobre el harness de auth, con la app de
 * produccion (panel, `/public/*` firmado y metricas) y un `FeatureGate` / fuente de features FALSOS que las pruebas abren
 * o cierran (`features`, por defecto todas). Lo sembrado lo escribe el rol `migrator`; las lecturas y escrituras de la
 * API pasan por el rol `app` con RLS.
 */

export const LOREM =
  "Calcular el valor de una casa requiere mirar propiedades comparables de la zona, el estado de conservacion y la demanda actual del barrio.";

export type TiptapInput = Record<string, unknown>;

/** Documento valido (>= 100 caracteres de texto). Cada llamada devuelve una copia nueva. */
export function doc(...blocks: TiptapInput[]): TiptapInput {
  return {
    type: "doc",
    content: blocks.length > 0 ? blocks : [paragraph(`${LOREM} ${LOREM}`)],
  };
}

export const paragraph = (text: string): TiptapInput => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});

export interface BlogWorld {
  readonly h: AuthHarness;
  readonly w: InventoryWorld;
  readonly app: Express;
  readonly tenantId: Record<TenantKey, string>;
  /** Features habilitadas del plan de prueba (por defecto todas). */
  readonly features: Set<FeatureKey>;
  q<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  get(user: UserKey, url: string): request.Test;
  post(user: UserKey, url: string, body?: object): request.Test;
  put(user: UserKey, url: string, body?: object): request.Test;
  /** Cuerpo valido de `POST /posts` (traduccion en es publicable, portada de A). */
  postBody(tenant?: TenantKey, overrides?: Record<string, unknown>): Record<string, unknown>;
  translation(overrides?: Record<string, unknown>): Record<string, unknown>;
  /** Crea una nota por la API y devuelve su detalle. */
  createPost(
    user: UserKey,
    overrides?: Record<string, unknown>,
  ): Promise<{ id: string; slug: string; body: Record<string, unknown> }>;
  /** Crea y publica una nota por la API. */
  publishPost(
    user: UserKey,
    overrides?: Record<string, unknown>,
  ): Promise<{ id: string; slug: string }>;
  /** GET firmado por el sitio del tenant (por defecto con su propia clave). */
  pub(
    path: string,
    options?: { tenant?: TenantKey; signWith?: TenantKey | "none"; declare?: string },
  ): request.Test;
  coverId(tenant: TenantKey, name?: string): string;
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function startBlogWorld(
  options: { metricPartitions?: { from: string; to: string } } = {},
): Promise<BlogWorld> {
  const h = await startAuthHarness(
    options.metricPartitions ? { metricPartitions: options.metricPartitions } : {},
  );
  const features = new Set<FeatureKey>(FEATURE_KEYS);
  const siteKeys: Record<TenantKey, string> = { a: "", b: "" };
  const tenantId: Record<TenantKey, string> = { a: "", b: "" };
  const { app } = h.build({}, undefined, {
    featureGate: {
      isEnabled: ({ feature }) => Promise.resolve(features.has(feature as FeatureKey)),
    },
    publicSite: {
      locationKey: randomBytes(32),
      features: { enabledFeatures: () => Promise.resolve([...features]) },
    },
    metrics: {},
  });
  let w!: InventoryWorld;

  const q = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> => (await h.migrator.query(sql, params)).rows as T[];

  const prepare = async (): Promise<void> => {
    features.clear();
    for (const key of FEATURE_KEYS) features.add(key);
    // La siembra deja una nota publicada por tenant (isolation): estas pruebas cuentan solo las suyas.
    await h.migrator.query(`DELETE FROM "Post"`);
    w = await prepareInventoryWorld(h);
    tenantId.a = h.seed.a.id;
    tenantId.b = h.seed.b.id;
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
  };
  await prepare();

  const coverId = (tenant: TenantKey, name = "portada-1"): string =>
    `smartprop/${tenantId[tenant]}/blog/${name}`;

  const translation = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    locale: "es",
    title: "Como calcular el valor de tu casa",
    excerpt: "Una guia corta para tasar tu propiedad con datos reales.",
    coverAlt: "Frente de una casa con jardin",
    contentJson: doc(),
    ...overrides,
  });

  const world: BlogWorld = {
    h,
    get w() {
      return w;
    },
    app,
    tenantId,
    features,
    q,
    get: (user, url) => request(app).get(url).set(w.as(user)),
    post: (user, url, body = {}) => request(app).post(url).set(w.as(user)).send(body),
    put: (user, url, body = {}) => request(app).put(url).set(w.as(user)).send(body),
    postBody: (tenant = "a", overrides = {}) => ({
      coverCloudinaryId: coverId(tenant),
      translations: [translation()],
      ...overrides,
    }),
    translation,
    async createPost(user, overrides = {}) {
      const tenant: TenantKey = user.endsWith("B") ? "b" : "a";
      const body = world.postBody(tenant, overrides);
      const res = await world.post(user, "/api/v1/posts", body);
      if (res.status !== 201) {
        throw new Error(`createPost: ${String(res.status)} ${JSON.stringify(res.body)}`);
      }
      const data = (res.body as { data: { id: string; translations: Array<{ slug: string }> } })
        .data;
      return { id: data.id, slug: data.translations[0]!.slug, body };
    },
    async publishPost(user, overrides = {}) {
      const created = await world.createPost(user, overrides);
      const res = await world.post(user, `/api/v1/posts/${created.id}/transition`, {
        to: "published",
      });
      if (res.status !== 200) {
        throw new Error(`publishPost: ${String(res.status)} ${JSON.stringify(res.body)}`);
      }
      return { id: created.id, slug: created.slug };
    },
    pub(path, opts = {}) {
      const tenant = opts.tenant ?? "a";
      const declared = opts.declare ?? tenantId[tenant];
      const signWith = opts.signWith ?? tenant;
      const key = signWith === "none" ? randomBytes(24).toString("hex") : siteKeys[signWith];
      const timestamp = Math.floor(h.clock.now().getTime() / 1000);
      const nonce = randomBytes(16).toString("hex");
      const headers = {
        [SITE_HEADERS.tenantId]: declared,
        [SITE_HEADERS.timestamp]: String(timestamp),
        [SITE_HEADERS.nonce]: nonce,
        [SITE_HEADERS.signature]: signSiteRequest(key, {
          method: "GET",
          url: path,
          timestamp,
          nonce,
          tenantId: declared,
          body: "",
        }),
      };
      let req = request(app).get(path);
      for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
      return req;
    },
    coverId,
    async reset() {
      await h.reset();
      await prepare();
    },
    async close() {
      await h.close();
    },
  };
  return world;
}
