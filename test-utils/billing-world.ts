import { randomBytes } from "node:crypto";
import type { ProviderPayment, ProviderSubscription } from "@smartprop/shared";
import type { Express } from "express";
import type { Client } from "pg";
import request from "supertest";
import type { AppDeps } from "../src/app.js";
import {
  FakeMercadoPagoClient,
  signMercadoPagoWebhook,
  type MercadoPagoClient,
} from "../src/integrations/mercadopago/index.js";
import type { BillingConfig } from "../src/modules/billing/billing.config.js";
import { createErrorLogService } from "../src/shared/errorlog/index.js";
import {
  cookieHeader,
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "./auth-harness.js";
import {
  prepareInventoryWorld,
  type InventoryWorld,
  type TenantKey,
  type UserKey,
} from "./inventory-fixtures.js";

/**
 * Mundo de las pruebas de facturacion (M8-03): dos tenants (A: Premium, B: Base) sobre el harness de auth, con el cableado
 * de produccion del modulo `billing` y Mercado Pago FALSO (nunca se llama a Mercado Pago). Las pruebas siembran lo que
 * "el proveedor responde" y firman los webhooks con el secreto del mundo.
 */

export interface WebhookOptions {
  /** Cuerpo del webhook (por defecto, un `payment` con `dataId`). */
  body?: unknown;
  /** `data.id` de la URL (lo que firma Mercado Pago). `null` = sin `data.id`. */
  dataId?: string | null;
  requestId?: string | null;
  ts?: string;
  /** Secreto con que se firma (por defecto, el correcto). */
  secret?: string;
  /** Header `x-signature` crudo: reemplaza a la firma calculada. `null` = sin header. */
  signature?: string | null;
  /** Reemplaza el tipo del cuerpo por defecto. */
  type?: string;
}

export interface BillingWorld {
  readonly h: AuthHarness;
  readonly w: InventoryWorld;
  readonly app: Express;
  readonly provider: FakeMercadoPagoClient;
  readonly webhookSecret: string;
  readonly tenantId: Record<TenantKey, string>;
  q<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  get(user: UserKey, url: string): request.Test;
  post(user: UserKey, url: string, body?: object): request.Test;
  /** Un `ProviderPayment` aprobado por el precio de la suscripcion del tenant (editable con `overrides`). */
  paymentFor(tenant: TenantKey, overrides?: Partial<ProviderPayment>): Promise<ProviderPayment>;
  /** Siembra en el proveedor la suscripcion con su proximo cobro (lo que `GET /preapproval` devolveria). */
  seedProviderSubscription(
    tenant: TenantKey,
    nextPaymentDay: string | null,
    overrides?: Partial<ProviderSubscription>,
  ): Promise<ProviderSubscription>;
  /** POST firmado a `/webhooks/mercadopago`. */
  webhook(dataId: string, options?: WebhookOptions): request.Test;
  /** Siembra el pago en el proveedor y entrega el webhook firmado (`payment`). */
  deliver(payment: ProviderPayment, options?: WebhookOptions): request.Test;
  /** Superadmin con 2FA (backoffice): inicia sesion y deja el access token en `root`. */
  root: string;
  signInRoot(): Promise<string>;
  /** Pedido al backoffice con el token del superadmin (`signInRoot` primero). */
  admin(method: "get" | "post", url: string, body?: object): request.Test;
  tenantStatus(tenant: TenantKey): Promise<string>;
  setTenantStatus(tenant: TenantKey, status: string): Promise<void>;
  setPeriodEnd(tenant: TenantKey, day: string | null): Promise<void>;
  subscription(tenant: TenantKey): Promise<Record<string, unknown>>;
  payments(tenant: TenantKey): Promise<Array<Record<string, unknown>>>;
  /** Alertas del registro nativo de errores de facturacion (tipo y tenant, sin mensaje). */
  billingAlerts(): Promise<Array<{ errorType: string; tenantId: string | null }>>;
  /** Cambia el precio MENSUAL de un plan: `Plan.priceAmount` y su `PlanPrice` mensual (el checkout lee este ultimo, D43.4). */
  setMonthlyPrice(slug: string, amount: number): Promise<void>;
  /**
   * Cuantas conexiones de la base esperan HOY un bloqueo (`pg_stat_activity`, `wait_event_type = 'Lock'`). Solo OBSERVA: `migrator`
   * y `app` no ven el estado de las sesiones de otros roles, asi que se consulta con una conexion de superusuario.
   */
  blockedBackends(): Promise<number>;
  /** Vuelve a sembrar la base (y el proveedor falso) y recrea las sesiones. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

let paymentCounter = 0;

export async function startBillingWorld(
  options: {
    billing?: Partial<BillingConfig>;
    appExtra?: Pick<AppDeps, "errorLog">;
    /**
     * Cliente de Mercado Pago que usa la API en lugar del falso (p. ej. el real con un `fetch` inyectado para probar sus politicas).
     * `world.provider` sigue siendo el falso: las pruebas lo siembran y, con este cliente, lo ignoran.
     */
    apiProvider?: MercadoPagoClient;
  } = {},
): Promise<BillingWorld> {
  const h = await startAuthHarness();
  const provider = new FakeMercadoPagoClient();
  const webhookSecret = randomBytes(24).toString("hex");
  const errorLog = createErrorLogService({ sequelize: h.sequelize, clock: h.clock });
  const { app } = h.build(
    {},
    undefined,
    {
      billing: {
        provider: options.apiProvider ?? provider,
        webhookSecrets: [webhookSecret],
        ...(options.billing ? { config: options.billing } : {}),
      },
    },
    options.appExtra ?? { errorLog },
  );
  let w!: InventoryWorld;
  const tenantId: Record<TenantKey, string> = { a: "", b: "" };

  const prepare = async (): Promise<void> => {
    w = await prepareInventoryWorld(h);
    tenantId.a = h.seed.a.id;
    tenantId.b = h.seed.b.id;
    // La fecha del reloj falso es la de las pruebas: el periodo sembrado (fecha real de la base + 20) se fija explicito.
    await h.migrator.query(`UPDATE "Subscription" SET "currentPeriodEnd" = '2026-11-20'`);
  };
  await prepare();

  /** Conexion de superusuario SOLO para observar `pg_stat_activity` (nunca para aserciones de aislamiento). */
  let monitor: Client | null = null;
  const monitorClient = async (): Promise<Client> => (monitor ??= await h.pg.connect("superuser"));

  /** Espera (consultando, sin esperas fijas) a que ninguna otra conexion tenga una sentencia o transaccion en curso. */
  const settle = async (): Promise<void> => {
    const observer = await monitorClient();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { rows } = await observer.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()
            AND backend_type = 'client backend' AND state <> 'idle'`,
      );
      if (rows[0]!.n === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  const q = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> => (await h.migrator.query(sql, params)).rows as T[];

  /** UPDATE de `Tenant` con el rol del backoffice (el trigger solo deja al superadmin tocar `status`). */
  const asSuperadmin = async (sql: string, params: unknown[]): Promise<void> => {
    await h.migrator.query("BEGIN");
    try {
      await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await h.migrator.query(sql, params);
      await h.migrator.query("COMMIT");
    } catch (error) {
      await h.migrator.query("ROLLBACK");
      throw error;
    }
  };

  const world: BillingWorld = {
    h,
    get w() {
      return w;
    },
    app,
    provider,
    webhookSecret,
    tenantId,
    q,
    get: (user, url) => request(app).get(url).set(w.as(user)),
    post: (user, url, body) =>
      request(app)
        .post(url)
        .set(w.as(user))
        .send(body ?? {}),
    async paymentFor(tenant, overrides = {}) {
      const [sub] = await q<{
        id: string;
        priceSnapshot: number;
        providerSubscriptionId: string | null;
      }>(
        `SELECT "id","priceSnapshot","providerSubscriptionId" FROM "Subscription" WHERE "tenantId" = $1`,
        [tenantId[tenant]],
      );
      paymentCounter += 1;
      return {
        providerPaymentId: `mp-pay-test-${String(paymentCounter)}`,
        status: "approved",
        amount: sub!.priceSnapshot,
        currency: "ARS",
        externalReference: `sub:${sub!.id}`,
        providerSubscriptionId: sub!.providerSubscriptionId,
        createdAt: h.clock.now().toISOString(),
        approvedAt: h.clock.now().toISOString(),
        ...overrides,
      };
    },
    async seedProviderSubscription(tenant, nextPaymentDay, overrides = {}) {
      const [sub] = await q<{
        id: string;
        priceSnapshot: number;
        providerSubscriptionId: string | null;
      }>(
        `SELECT "id","priceSnapshot","providerSubscriptionId" FROM "Subscription" WHERE "tenantId" = $1`,
        [tenantId[tenant]],
      );
      const subscription: ProviderSubscription = {
        providerSubscriptionId: sub!.providerSubscriptionId!,
        status: "authorized",
        amount: sub!.priceSnapshot,
        currency: "ARS",
        externalReference: `sub:${sub!.id}`,
        nextPaymentDay,
        ...overrides,
      };
      provider.setSubscription(subscription);
      return subscription;
    },
    webhook(dataId, options = {}) {
      const requestId = options.requestId === undefined ? "req-test-1" : options.requestId;
      const ts = options.ts ?? String(Math.floor(h.clock.now().getTime() / 1000));
      const urlId = options.dataId === undefined ? dataId : options.dataId;
      let header: string | null;
      if (options.signature !== undefined) header = options.signature;
      else {
        header = signMercadoPagoWebhook({
          secret: options.secret ?? webhookSecret,
          dataId: urlId,
          requestId: requestId ?? "req-test-1",
          ts,
        });
      }
      const body = options.body ?? {
        type: options.type ?? "payment",
        action: "payment.updated",
        live_mode: false,
        data: { id: dataId },
      };
      let req = request(app).post(
        `/api/v1/webhooks/mercadopago${urlId === null ? "" : `?data.id=${encodeURIComponent(urlId)}`}`,
      );
      if (header !== null) req = req.set("x-signature", header);
      if (requestId !== null) req = req.set("x-request-id", requestId);
      return req.send(body as object);
    },
    deliver(payment, options = {}) {
      provider.setPayment(payment);
      return world.webhook(payment.providerPaymentId, options);
    },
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
    admin(method, url, body) {
      const agent = request(app);
      const req = (method === "post" ? agent.post(url) : agent.get(url)).set({
        Authorization: `Bearer ${world.root}`,
      });
      return method === "post" ? req.send(body ?? {}) : req;
    },
    async tenantStatus(tenant) {
      return (
        await q<{ status: string }>(`SELECT "status" FROM "Tenant" WHERE "id" = $1`, [
          tenantId[tenant],
        ])
      )[0]!.status;
    },
    setTenantStatus: (tenant, status) =>
      asSuperadmin(`UPDATE "Tenant" SET "status" = $2 WHERE "id" = $1`, [tenantId[tenant], status]),
    async setPeriodEnd(tenant, day) {
      await q(`UPDATE "Subscription" SET "currentPeriodEnd" = $2 WHERE "tenantId" = $1`, [
        tenantId[tenant],
        day,
      ]);
    },
    async subscription(tenant) {
      // `date` se lee como texto (`YYYY-MM-DD`): el cliente `pg` lo convertiria a un `Date` con la zona de la maquina.
      return (
        await q(
          `SELECT s.*, s."currentPeriodEnd"::text AS "currentPeriodEnd" FROM "Subscription" s WHERE "tenantId" = $1`,
          [tenantId[tenant]],
        )
      )[0]!;
    },
    payments(tenant) {
      return q(`SELECT * FROM "Payment" WHERE "tenantId" = $1 ORDER BY "createdAt", "id"`, [
        tenantId[tenant],
      ]);
    },
    billingAlerts() {
      return q(
        `SELECT "errorType","tenantId" FROM "ErrorLog" WHERE "errorType" LIKE 'Billing%' ORDER BY "errorType"`,
      );
    },
    async setMonthlyPrice(slug, amount) {
      await q(`UPDATE "Plan" SET "priceAmount" = $2 WHERE "slug" = $1`, [slug, amount]);
      await q(
        `UPDATE "PlanPrice" SET "amount" = $2 WHERE "billingCycle" = 'monthly'
            AND "planId" = (SELECT "id" FROM "Plan" WHERE "slug" = $1)`,
        [slug, amount],
      );
    },
    async blockedBackends() {
      const { rows } = await (
        await monitorClient()
      ).query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()
            AND wait_event_type = 'Lock'`,
      );
      return Number(rows[0]!.n);
    },
    async reset() {
      // El TRUNCATE de la siembra toma bloqueos exclusivos: si algo del test anterior sigue corriendo en el servidor (p. ej. el
      // registro de un error 5xx que se escribe despues de responder), se espera a que termine en vez de interbloquear.
      await settle();
      await h.reset();
      provider.reset();
      await prepare();
    },
    async close() {
      await monitor?.end().catch(() => undefined);
      await h.close();
    },
  };
  return world;
}
