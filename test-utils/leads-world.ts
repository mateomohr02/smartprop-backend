import { randomBytes } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import {
  FAKE_TURNSTILE_TOKENS,
  FakeTurnstileVerifier,
} from "../src/integrations/turnstile/index.js";
import type { SecurityDeps } from "../src/app.js";
import type { LeadsConfig } from "../src/modules/leads/leads.config.js";
import { SITE_HEADERS, signSiteRequest } from "../src/shared/middlewares/index.js";
import { startAuthHarness, type AuthHarness } from "./auth-harness.js";
import {
  prepareInventoryWorld,
  type InventoryWorld,
  type TenantKey,
  type UserKey,
} from "./inventory-fixtures.js";

/**
 * Mundo de las pruebas del CRM de leads (M5-02): dos tenants (A y B) sobre el harness de auth, con usuarios de cada
 * rol (`prepareInventoryWorld`), claves de sitio, la app con el cableado de produccion del modulo `leads` (Turnstile
 * FALSO: nunca se llama a Cloudflare) y atajos para firmar el formulario del sitio y llamar al panel.
 * Todo lo sembrado lo escribe el rol `migrator`; las lecturas y escrituras de la API pasan por el rol `app` con RLS.
 */

export const PUBLIC_LEADS_PATH = "/api/v1/public/leads";
export const PUBLIC_EVENTS_PATH = "/api/v1/public/events";
/** User-agent de un visitante real (el sitio lo manda firmado en el formulario y dentro del lote del beacon). */
export const VISITOR_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";

export interface SubmitOptions {
  /** Clave con la que se firma (`none` = clave inventada). Por defecto la del propio tenant. */
  signWith?: TenantKey | "none";
  /** Tenant que el request DECLARA en el header (por defecto, el propio). */
  declare?: string;
  /**
   * IP del visitante que el sitio manda dentro de la firma (obligatoria en el formulario). Por defecto, una IP distinta en
   * cada llamada (no comparten contador); `null` = no mandarla (para probar el 422).
   */
  clientIp?: string | null;
  /** User-agent del visitante firmado en el formulario; por defecto uno real. `null` = no mandarlo. */
  userAgent?: string | null;
  /** Cuerpo crudo (anula `fields`): para probar JSON invalido o formas raras. */
  raw?: string;
  /** Segundos desde epoch; por defecto, el del reloj de prueba. */
  timestamp?: number;
}

export interface LeadsWorld {
  readonly h: AuthHarness;
  readonly w: InventoryWorld;
  readonly app: Express;
  readonly turnstile: FakeTurnstileVerifier;
  readonly tenantId: Record<TenantKey, string>;
  readonly siteKeys: Record<TenantKey, string>;
  /** Publicacion publicada sembrada de cada tenant (agente: el agent del tenant). */
  readonly listingId: Record<TenantKey, string>;
  q<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Cuerpo valido del formulario (con el token de Turnstile valido del falso), mas los cambios de `fields`. */
  publicBody(fields?: Record<string, unknown>): Record<string, unknown>;
  /** `POST /public/leads` firmado por el sitio del tenant. */
  submit(
    tenant: TenantKey,
    fields?: Record<string, unknown>,
    options?: SubmitOptions,
  ): request.Test;
  /**
   * Lote del beacon (`POST /public/events`) firmado como el servidor del sitio: la misma IP y user-agent que el
   * formulario del mismo visitante. Solo con `security.metrics` activo.
   */
  postEvents(
    tenant: TenantKey,
    events: unknown[],
    visitor: { clientIp: string; userAgent?: string },
  ): request.Test;
  get(user: UserKey, url: string): request.Test;
  post(user: UserKey, url: string, body?: object): request.Test;
  put(user: UserKey, url: string, body?: object): request.Test;
  /** Crea (como migrator) una publicacion en borrador del tenant. */
  draftListing(tenant: TenantKey): Promise<string>;
  /** Crea (como migrator) una publicacion PUBLICADA del tenant, sin agente. */
  publishedListing(tenant: TenantKey): Promise<string>;
  /** Cambia el estado del tenant como el backoffice (superadmin): `site_suspended`, `canceled`... */
  setTenantStatus(tenant: TenantKey, status: string): Promise<void>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function startLeadsWorld(
  options: {
    config?: Partial<LeadsConfig>;
    security?: Partial<SecurityDeps>;
    /** Particiones de `MetricEvent` para el dia del reloj de prueba (solo si la prueba ingesta metricas). */
    metricPartitions?: { from: string; to: string };
  } = {},
): Promise<LeadsWorld> {
  const h = await startAuthHarness(
    options.metricPartitions ? { metricPartitions: options.metricPartitions } : {},
  );
  const turnstile = new FakeTurnstileVerifier();
  const { app } = h.build({}, undefined, {
    leads: { turnstile, ...(options.config ? { config: options.config } : {}) },
    ...options.security,
  });
  const siteKeys: Record<TenantKey, string> = { a: "", b: "" };
  const tenantId: Record<TenantKey, string> = { a: "", b: "" };
  const listingId: Record<TenantKey, string> = { a: "", b: "" };
  let w!: InventoryWorld;
  let ipCounter = 0;

  const prepare = async (): Promise<void> => {
    w = await prepareInventoryWorld(h);
    // La siembra deja un job de ejemplo y un contacto con su lead por tenant: las pruebas cuentan lo que crea la API,
    // asi que arrancan sin ninguno (los leads se borran con sus actividades y visitas por cascada).
    await h.migrator.query(`DELETE FROM "OutboxJob"`);
    await h.migrator.query(`DELETE FROM "Lead"`);
    await h.migrator.query(`DELETE FROM "Consent"`);
    await h.migrator.query(`DELETE FROM "Contact"`);
    for (const key of ["a", "b"] as const) {
      tenantId[key] = h.seed[key].id;
      listingId[key] = h.seed[key].listingId;
      siteKeys[key] = randomBytes(24).toString("hex");
      // El trigger de Tenant solo deja tocar la clave al superadmin: se siembra con ese rol.
      await h.migrator.query("BEGIN");
      try {
        await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
        await h.migrator.query(`UPDATE "Tenant" SET "siteApiKeyEnc" = $1 WHERE "id" = $2`, [
          h.cipher.encrypt(siteKeys[key], tenantId[key]),
          tenantId[key],
        ]);
        await h.migrator.query("COMMIT");
      } catch (error) {
        await h.migrator.query("ROLLBACK");
        throw error;
      }
    }
  };
  await prepare();

  const publicBody = (fields: Record<string, unknown> = {}): Record<string, unknown> => {
    const merged: Record<string, unknown> = {
      name: "Juana Pérez",
      email: "juana.perez@example.com",
      locale: "es",
      consent: true,
      consentTextVersion: 1,
      turnstileToken: FAKE_TURNSTILE_TOKENS.valid,
      ...fields,
    };
    return Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined));
  };

  const world: LeadsWorld = {
    h,
    get w() {
      return w;
    },
    app,
    turnstile,
    tenantId,
    siteKeys,
    listingId,
    q: (sql, params) => w.q(sql, params),
    publicBody,
    submit(tenant, fields = {}, opts = {}) {
      const bodyText = opts.raw ?? JSON.stringify(publicBody(fields));
      const declared = opts.declare ?? tenantId[tenant];
      const signWith = opts.signWith ?? tenant;
      const key = signWith === "none" ? randomBytes(24).toString("hex") : siteKeys[signWith];
      const timestamp = opts.timestamp ?? Math.floor(h.clock.now().getTime() / 1000);
      const nonce = randomBytes(16).toString("hex");
      ipCounter += 1;
      const clientIp =
        opts.clientIp === null
          ? undefined
          : (opts.clientIp ??
            `198.51.${String(Math.floor(ipCounter / 250))}.${String((ipCounter % 250) + 1)}`);
      const userAgent = opts.userAgent === null ? undefined : (opts.userAgent ?? VISITOR_UA);
      const signature = signSiteRequest(key, {
        method: "POST",
        url: PUBLIC_LEADS_PATH,
        timestamp,
        nonce,
        tenantId: declared,
        body: bodyText,
        clientIp,
        userAgent,
      });
      const req = request(app)
        .post(PUBLIC_LEADS_PATH)
        .set("Content-Type", "application/json")
        .set(SITE_HEADERS.tenantId, declared)
        .set(SITE_HEADERS.timestamp, String(timestamp))
        .set(SITE_HEADERS.nonce, nonce)
        .set(SITE_HEADERS.signature, signature);
      if (clientIp !== undefined) req.set(SITE_HEADERS.clientIp, clientIp);
      if (userAgent !== undefined) req.set(SITE_HEADERS.userAgent, userAgent);
      return req.send(bodyText);
    },
    postEvents(tenant, events, visitor) {
      const bodyText = JSON.stringify({
        events,
        context: { userAgent: visitor.userAgent ?? VISITOR_UA, country: "AR", region: "S" },
      });
      const timestamp = Math.floor(h.clock.now().getTime() / 1000);
      const nonce = randomBytes(16).toString("hex");
      const signature = signSiteRequest(siteKeys[tenant], {
        method: "POST",
        url: PUBLIC_EVENTS_PATH,
        timestamp,
        nonce,
        tenantId: tenantId[tenant],
        body: bodyText,
        clientIp: visitor.clientIp,
      });
      return request(app)
        .post(PUBLIC_EVENTS_PATH)
        .set("Content-Type", "application/json")
        .set(SITE_HEADERS.tenantId, tenantId[tenant])
        .set(SITE_HEADERS.timestamp, String(timestamp))
        .set(SITE_HEADERS.nonce, nonce)
        .set(SITE_HEADERS.signature, signature)
        .set(SITE_HEADERS.clientIp, visitor.clientIp)
        .send(bodyText);
    },
    get: (user, url) => request(app).get(url).set(w.as(user)),
    post: (user, url, body = {}) => request(app).post(url).set(w.as(user)).send(body),
    put: (user, url, body = {}) => request(app).put(url).set(w.as(user)).send(body),
    async draftListing(tenant) {
      const propertyId = (
        await w.q<{ id: string }>(
          `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,'Calle Borrador 1') RETURNING "id"`,
          [tenantId[tenant], h.seed.catalog.propertyTypeId],
        )
      )[0]!.id;
      return (
        await w.q<{ id: string }>(
          `INSERT INTO "Listing" ("tenantId","propertyId","operation","status","priceAmount","priceCurrency")
           VALUES ($1,$2,'rent','draft',100000,'ARS') RETURNING "id"`,
          [tenantId[tenant], propertyId],
        )
      )[0]!.id;
    },
    async publishedListing(tenant) {
      const id = await world.draftListing(tenant);
      await w.q(
        `UPDATE "Listing" SET "status" = 'published', "publishedAt" = now() WHERE "id" = $1`,
        [id],
      );
      return id;
    },
    async setTenantStatus(tenant, status) {
      await h.migrator.query("BEGIN");
      try {
        await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
        await h.migrator.query(`UPDATE "Tenant" SET "status" = $2 WHERE "id" = $1`, [
          tenantId[tenant],
          status,
        ]);
        await h.migrator.query("COMMIT");
      } catch (error) {
        await h.migrator.query("ROLLBACK");
        throw error;
      }
    },
    async reset() {
      await h.reset();
      // `TRUNCATE` no pasa por RLS: limpia las metricas que dejo la ingesta de la prueba anterior.
      await h.migrator.query(`TRUNCATE "MetricEvent", "MetricRejection", "SearchEvent"`);
      turnstile.reset();
      await prepare();
    },
    async close() {
      await h.close();
    },
  };
  return world;
}
