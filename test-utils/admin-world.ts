import { randomBytes } from "node:crypto";
import {
  FEATURE_KEYS,
  type AdminSubscriptionSummaryDto,
  type FeatureKey,
  type PlanSlug,
  type TenantFeatureDto,
} from "@smartprop/shared";
import type { Express } from "express";
import type { Client } from "pg";
import request from "supertest";
import type {
  AdminBillingSource,
  SubscriptionInfo,
} from "../src/db/repositories/admin-billing.repository.js";
import { SITE_HEADERS, signSiteRequest } from "../src/shared/middlewares/index.js";
import {
  cookieHeader,
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "./auth-harness.js";

/**
 * Mundo de las pruebas del backoffice y del editor del sitio (M9-02): dos tenants (A y B), el superadmin con 2FA real,
 * las claves del sitio (para canjear la vista previa) y un puerto de planes/features EN MEMORIA (las tablas de M8 no
 * existen en esta rama: el adaptador SQL se prueba aparte, cuando estan). Todo lo sembrado lo escribe `migrator`.
 */
export class FakeAdminBilling implements AdminBillingSource {
  readonly subscriptions = new Map<string, SubscriptionInfo>();
  readonly overrides = new Map<string, TenantFeatureDto[]>();

  setPlan(tenantId: string, planSlug: PlanSlug, features: readonly FeatureKey[]): void {
    const summary: AdminSubscriptionSummaryDto = {
      planSlug,
      status: "active",
      billingCycle: "monthly",
      price: { amount: 5_000_000, currency: "ARS" },
      paymentProvider: "mercadopago",
      currentPeriodEnd: "2026-12-01",
    };
    this.subscriptions.set(tenantId, {
      summary,
      featuresSnapshot: { version: 1, planSlug, features: [...features] },
    });
  }

  planSlugs(tenantIds: readonly string[]): Promise<Map<string, PlanSlug>> {
    const out = new Map<string, PlanSlug>();
    for (const id of tenantIds) {
      const sub = this.subscriptions.get(id);
      if (sub) out.set(id, sub.summary.planSlug);
    }
    return Promise.resolve(out);
  }

  tenantIdsWithPlan(planSlug: PlanSlug): Promise<string[]> {
    return Promise.resolve(
      [...this.subscriptions.entries()]
        .filter(([, sub]) => sub.summary.planSlug === planSlug)
        .map(([id]) => id),
    );
  }

  findSubscription(tenantId: string): Promise<SubscriptionInfo | null> {
    return Promise.resolve(this.subscriptions.get(tenantId) ?? null);
  }

  listFeatureOverrides(tenantId: string): Promise<TenantFeatureDto[]> {
    return Promise.resolve(this.overrides.get(tenantId) ?? []);
  }

  replaceFeatureOverrides(
    tenantId: string,
    rows: Parameters<AdminBillingSource["replaceFeatureOverrides"]>[1],
  ): Promise<void> {
    // Como el SQL: las filas `plan` se conservan.
    const kept = (this.overrides.get(tenantId) ?? []).filter((row) => row.source === "plan");
    this.overrides.set(tenantId, [...kept, ...rows.map((row) => ({ ...row }))]);
    return Promise.resolve();
  }
}

export const ALL_FEATURE_KEYS: readonly FeatureKey[] = FEATURE_KEYS;

export interface AdminWorld {
  readonly h: AuthHarness;
  readonly app: Express;
  readonly migrator: Client;
  readonly billing: FakeAdminBilling;
  readonly siteKeys: { a: string; b: string };
  /** Access token del superadmin (con 2FA) de la corrida actual; `signInRoot` lo renueva tras un `reset`. */
  root: string;
  signInRoot(): Promise<string>;
  /** Cabecera `Authorization` de un token. */
  as(token: string): { Authorization: string };
  /** Pedido del SITIO (firma HMAC de ese tenant). `declare` permite declarar otro tenant (SEC-02). */
  /** Pedido GET del SITIO (firma HMAC de ese tenant), por ejemplo la lectura de una sesion de vista previa. */
  siteGet(
    path: string,
    options?: { tenant?: "a" | "b"; signWith?: "a" | "b" | "none"; declare?: string },
  ): request.Test;
  /** Pedido DELETE del SITIO (firma HMAC de ese tenant), por ejemplo revocar una sesion de vista previa. */
  siteDelete(
    path: string,
    options?: { tenant?: "a" | "b"; signWith?: "a" | "b" | "none"; declare?: string },
  ): request.Test;
  sitePost(
    path: string,
    body: unknown,
    options?: { tenant?: "a" | "b"; signWith?: "a" | "b" | "none"; declare?: string },
  ): request.Test;
  q<T extends object = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function startAdminWorld(): Promise<AdminWorld> {
  const h = await startAuthHarness();
  const billing = new FakeAdminBilling();
  const locationKey = randomBytes(32);
  const { app } = h.build({}, undefined, {
    admin: { billing },
    publicSite: {
      locationKey,
      features: { enabledFeatures: () => Promise.resolve([...ALL_FEATURE_KEYS]) },
    },
  });
  const siteKeys = { a: "", b: "" };

  const prepare = async (): Promise<void> => {
    await h.migrator.query("BEGIN");
    try {
      await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      for (const key of ["a", "b"] as const) {
        siteKeys[key] = randomBytes(24).toString("hex");
        await h.migrator.query(`UPDATE "Tenant" SET "siteApiKeyEnc" = $1 WHERE "id" = $2`, [
          h.cipher.encrypt(siteKeys[key], h.seed[key].id),
          h.seed[key].id,
        ]);
      }
      await h.migrator.query("COMMIT");
    } catch (error) {
      await h.migrator.query("ROLLBACK");
      throw error;
    }
  };
  await prepare();

  const world: AdminWorld = {
    h,
    app,
    migrator: h.migrator,
    billing,
    siteKeys,
    root: "",
    async signInRoot() {
      const first = await request(app).post("/api/v1/auth/login").send(loginBody(h.passwords.root));
      const challenge = parseSetCookies(first).sp_2fa!.value;
      const res = await request(app)
        .post("/api/v1/auth/login/2fa")
        .set("Cookie", cookieHeader({ challenge }))
        .send({ code: h.totp() });
      if (res.status !== 200) throw new Error(`el login del superadmin respondio ${res.status}`);
      world.root = parseSetCookies(res).sp_access!.value;
      return world.root;
    },
    as: (token) => ({ Authorization: `Bearer ${token}` }),
    siteGet(path, options = {}) {
      const tenant = options.tenant ?? "a";
      const signWith = options.signWith ?? tenant;
      const declared = options.declare ?? h.seed[tenant].id;
      const key = signWith === "none" ? randomBytes(24).toString("hex") : siteKeys[signWith];
      const timestamp = Math.floor(h.clock.now().getTime() / 1000);
      const nonce = randomBytes(16).toString("hex");
      return request(app)
        .get(path)
        .set(SITE_HEADERS.tenantId, declared)
        .set(SITE_HEADERS.timestamp, String(timestamp))
        .set(SITE_HEADERS.nonce, nonce)
        .set(
          SITE_HEADERS.signature,
          signSiteRequest(key, {
            method: "GET",
            url: path,
            timestamp,
            nonce,
            tenantId: declared,
            body: "",
          }),
        );
    },
    siteDelete(path, options = {}) {
      const tenant = options.tenant ?? "a";
      const signWith = options.signWith ?? tenant;
      const declared = options.declare ?? h.seed[tenant].id;
      const key = signWith === "none" ? randomBytes(24).toString("hex") : siteKeys[signWith];
      const timestamp = Math.floor(h.clock.now().getTime() / 1000);
      const nonce = randomBytes(16).toString("hex");
      return request(app)
        .delete(path)
        .set(SITE_HEADERS.tenantId, declared)
        .set(SITE_HEADERS.timestamp, String(timestamp))
        .set(SITE_HEADERS.nonce, nonce)
        .set(
          SITE_HEADERS.signature,
          signSiteRequest(key, {
            method: "DELETE",
            url: path,
            timestamp,
            nonce,
            tenantId: declared,
            body: "",
          }),
        );
    },
    sitePost(path, body, options = {}) {
      const tenant = options.tenant ?? "a";
      const signWith = options.signWith ?? tenant;
      const text = JSON.stringify(body);
      const declared = options.declare ?? h.seed[tenant].id;
      const key = signWith === "none" ? randomBytes(24).toString("hex") : siteKeys[signWith];
      const timestamp = Math.floor(h.clock.now().getTime() / 1000);
      const nonce = randomBytes(16).toString("hex");
      return request(app)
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
            body: text,
          }),
        )
        .send(text);
    },
    async q(sql, params = []) {
      // Como el script de platform y el backoffice: con el rol de superadmin (el trigger de `Tenant` protege columnas).
      await h.migrator.query("BEGIN");
      try {
        await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
        const { rows } = await h.migrator.query(sql, params);
        await h.migrator.query("COMMIT");
        return rows as never;
      } catch (error) {
        await h.migrator.query("ROLLBACK");
        throw error;
      }
    },
    async reset() {
      billing.subscriptions.clear();
      billing.overrides.clear();
      await h.reset();
      await prepare();
    },
    close: () => h.close(),
  };
  return world;
}
