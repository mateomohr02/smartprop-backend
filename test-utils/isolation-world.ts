import { randomBytes } from "node:crypto";
import { FEATURE_KEYS, type UserRole } from "@smartprop/shared";
import type { Express } from "express";
import type { Client } from "pg";
import { pino } from "pino";
import type { Sequelize } from "sequelize";
import { createApp } from "../src/app.js";
import { MODEL_REGISTRY, tenantColumnTables } from "../src/db/tenant-models.js";
import { FakeExportStorage } from "../src/integrations/export-storage/index.js";
import { FakeGoogleOAuthProvider } from "../src/integrations/google-oauth/index.js";
import { FakeMercadoPagoClient } from "../src/integrations/mercadopago/index.js";
import { FakeTurnstileVerifier } from "../src/integrations/turnstile/index.js";
import type { SiteFeatureSource } from "../src/modules/public-site/public-site.config.js";
import type { FakeClock } from "../src/shared/clock/index.js";
import type { Cipher } from "../src/shared/crypto/index.js";
import { createRouteRegistry, type RouteRegistry } from "../src/shared/http/route-registry.js";
import {
  createTicketService,
  type JwtService,
  type TicketService,
} from "../src/shared/jwt/index.js";
import {
  SITE_HEADERS,
  signSiteRequest,
  type FeatureGate,
} from "../src/shared/middlewares/index.js";
import {
  PANEL_ORIGIN,
  startAuthHarness,
  TEST_BCRYPT_COST,
  type AuthHarness,
} from "./auth-harness.js";
import type { TestPostgres } from "./postgres.js";
import type { SeedResult } from "./seed.js";
import { ensureSessions } from "./sessions.js";

export type TenantKey = "a" | "b";

/** Clave del servidor del sitio comercial (`SMARTPROP_SERVER_SECRET`) de la suite: firma la IP del visitante (M10-02). */
export const ISO_SERVER_SECRET = "i".repeat(40);
export type PanelRole = Extract<UserRole, "owner" | "admin" | "agent">;

/** Plan de prueba: todas las features habilitadas (la suite prueba aislamiento, no planes). */
const ALLOW_ALL_FEATURES: FeatureGate = { isEnabled: () => Promise.resolve(true) };

/** Plan de prueba del sitio publico: segundo idioma y blog habilitados (A usa espanol y portugues). */
const ALLOW_ALL_SITE_FEATURES: SiteFeatureSource = {
  enabledFeatures: () => Promise.resolve([...FEATURE_KEYS]),
};

export interface SignOptions {
  method: string;
  /** Ruta y query tal como viajan. */
  url: string;
  /** Tenant que el request DECLARA (header). */
  declaredTenantId: string;
  /** De que tenant es la clave con la que se firma (`none` = clave inventada). */
  signWith: TenantKey | "none";
  body?: string;
  /** Segundos desde epoch; por defecto, el del reloj de prueba. */
  timestamp?: number;
  /** IP y user-agent del visitante (ingesta de metricas, M6-02): viajan en headers y van DENTRO de la firma. */
  clientIp?: string;
  userAgent?: string;
}

/**
 * El mundo de la suite de aislamiento: un Postgres real con RLS, dos tenants sembrados (A y B, cada uno
 * con owner, admin y agent, con contrasenas y sesiones vivas), claves de sitio, tokens y la app de
 * Express armada con el cableado REAL de produccion (`createApp` con auth, usuarios, rate limiter y
 * desafio de 2FA). Todo lo aleatorio se genera en cada corrida: no hay secretos en el repo.
 *
 * `seed`, `passwords`, los ids de admin y las claves de sitio se REEMPLAZAN en `reset()`: los casos
 * deben leerlos del mundo en cada uso, no guardarlos.
 */
export interface IsolationWorld {
  readonly harness: AuthHarness;
  readonly pg: TestPostgres;
  /** Rol `migrator` (BYPASSRLS): SOLO para sembrar y para leer el estado de B antes/despues. */
  readonly migrator: Client;
  /** Rol `app` (RLS activo). */
  readonly appClient: Client;
  readonly sequelize: Sequelize;
  readonly seed: SeedResult;
  readonly clock: FakeClock;
  readonly cipher: Cipher;
  readonly jwt: JwtService;
  readonly adminIds: Record<TenantKey, string>;
  readonly adminEmails: Record<TenantKey, string>;
  readonly siteKeys: Record<TenantKey, string>;
  /** Mercado Pago FALSO que usa la app (M8-03) y el secreto con que se firman sus webhooks de prueba. */
  readonly billing: { provider: FakeMercadoPagoClient; webhookSecret: string };
  /** Almacen FALSO de las exportaciones a pedido (M8-04). */
  readonly exportStorage: FakeExportStorage;
  /** Inicio de sesion con Google (D28): proveedor FALSO en memoria y el servicio de tickets de la app. */
  readonly google: {
    provider: FakeGoogleOAuthProvider;
    tickets: TicketService;
    appBaseUrl: string;
  };
  /** Contrasenas en claro de los usuarios sembrados (owner y agent de A y B, y el superadmin). */
  readonly passwords: AuthHarness["passwords"];
  /** La app de produccion (sin rutas extra). */
  readonly app: Express;
  /** Arma una app nueva (y su registro) con el cableado de produccion mas rutas extra opcionales. */
  buildApp(extraRoutes?: (registry: RouteRegistry) => void): {
    app: Express;
    registry: RouteRegistry;
  };
  panelToken(tenant: TenantKey, role: PanelRole): string;
  /** Token de un usuario de `userOf` pero con el claim `tid` de OTRO tenant (token manipulado). */
  forgedTenantToken(userOf: TenantKey, claimTenant: TenantKey): string;
  superadminToken(): string;
  /** Codigo TOTP del superadmin sembrado, `offsetSteps` pasos de 30 s respecto del reloj actual (D25: 2FA en cada descarga). */
  superadminTotp(offsetSteps?: number): string;
  signedHeaders(options: SignOptions): Record<string, string>;
  /** Deja la base como recien sembrada (otros ids), contadores en cero, admins, claves y sesiones. */
  reset(): Promise<void>;
  /** Crea un usuario nuevo del tenant (con sesion viva) para casos que lo modifican o desactivan. */
  createUser(tenant: TenantKey, role: "admin" | "agent"): Promise<string>;
  stop(): Promise<void>;
}

export async function startIsolationWorld(): Promise<IsolationWorld> {
  const rateLimitSalt = randomBytes(24).toString("hex");
  const harness = await startAuthHarness({
    rateLimitSalt,
    metricPartitions: { from: "2026-11-10", to: "2026-11-13" },
  });
  const { pg, migrator, sequelize, clock, cipher, jwt } = harness;
  const appClient = await pg.connect("app");
  const siteKeys: Record<TenantKey, string> = { a: "", b: "" };
  const billing = {
    provider: new FakeMercadoPagoClient(),
    webhookSecret: randomBytes(24).toString("hex"),
  };
  const exportStorage = new FakeExportStorage();
  const google = {
    provider: new FakeGoogleOAuthProvider(),
    tickets: createTicketService({
      secrets: ["g".repeat(48)],
      ttlSeconds: 60,
      clock: harness.clock,
    }),
    appBaseUrl: "https://panel.example.test",
  };
  const adminIds = {} as Record<TenantKey, string>;
  const adminEmails = {} as Record<TenantKey, string>;
  let sessions = new Map<string, string>();
  let userCounter = 0;

  const authConfig = {
    bcryptCost: TEST_BCRYPT_COST,
    forgotMinDurationMs: 0,
    allowedOrigins: [PANEL_ORIGIN],
  };

  // No se usa `harness.build()`: agrega rutas de sondeo y el registro dejaria de ser el de produccion.
  const buildApp = (extraRoutes?: (registry: RouteRegistry) => void) => {
    const registry = createRouteRegistry();
    const app = createApp({
      env: { NODE_ENV: "test", CORS_ORIGINS: [PANEL_ORIGIN] },
      logger: pino({ level: "silent" }),
      clock,
      registry,
      rateLimiter: harness.limiter,
      security: {
        sequelize,
        jwt,
        challenge: harness.challenge,
        cipher,
        rateLimitSalt,
        auth: authConfig,
        google: {
          provider: google.provider,
          ticket: google.tickets,
          appBaseUrl: google.appBaseUrl,
        },
        siteSignatureToleranceSeconds: 60,
        featureGate: ALLOW_ALL_FEATURES,
        media: { storage: harness.mediaStorage },
        // Rutas publicas del sitio (M4-02) con el cableado de produccion; features habilitadas (como ALLOW_ALL_FEATURES).
        publicSite: { locationKey: randomBytes(32), features: ALLOW_ALL_SITE_FEATURES },
        // CRM de leads (M5-02): formulario publico y rutas del panel, con Turnstile FALSO (nunca se llama a Cloudflare).
        leads: { turnstile: new FakeTurnstileVerifier() },
        // Ingesta de metricas (M6-02) con el cableado de produccion.
        metrics: {},
        // Facturacion (M8-03): rutas del panel y webhook con Mercado Pago FALSO (nunca se llama a Mercado Pago).
        billing: { provider: billing.provider, webhookSecrets: [billing.webhookSecret] },
        // Exportacion a pedido (M8-04): rutas del backoffice con el almacen FALSO.
        exports: { storage: exportStorage },
        // Contacto comercial de SmartProp (M10-02): sin tenant; exige la IP del visitante firmada con la clave del servidor.
        smartpropServerSecrets: [ISO_SERVER_SECRET],
        commercial: { turnstile: new FakeTurnstileVerifier() },
      },
      ...(extraRoutes ? { extraRoutes } : {}),
    });
    return { app, registry };
  };

  /** Claves de sitio, usuarios admin y sesiones vivas sobre la base recien sembrada. */
  const prepare = async (): Promise<void> => {
    const { seed } = harness;
    for (const key of ["a", "b"] as const) {
      siteKeys[key] = randomBytes(24).toString("hex");
      // El trigger de Tenant solo deja tocar la clave al superadmin: se siembra con ese rol.
      await migrator.query("BEGIN");
      try {
        await migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
        await migrator.query(`UPDATE "Tenant" SET "siteApiKeyEnc" = $1 WHERE "id" = $2`, [
          cipher.encrypt(siteKeys[key], seed[key].id),
          seed[key].id,
        ]);
        await migrator.query("COMMIT");
      } catch (error) {
        await migrator.query("ROLLBACK");
        throw error;
      }
      const email = `admin-${key}@example.com`;
      const { rows } = await migrator.query<{ id: string }>(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
         VALUES ($1,'admin',$2,$2,$3,$4) RETURNING "id"`,
        [seed[key].id, email, `Usuario admin ${key}`, `hash-de-prueba-admin-${key}`],
      );
      adminIds[key] = rows[0]!.id;
      adminEmails[key] = email;
    }
    sessions = await ensureSessions(migrator);
  };
  await prepare();

  const sid = (userId: string): string => {
    const family = sessions.get(userId);
    if (!family) throw new Error(`el usuario ${userId} no tiene sesion viva en el mundo de prueba`);
    return family;
  };
  const userIdOf = (tenant: TenantKey, role: PanelRole): string =>
    role === "owner"
      ? harness.seed[tenant].ownerId
      : role === "agent"
        ? harness.seed[tenant].agentId
        : adminIds[tenant];

  const { app } = buildApp();
  const world: IsolationWorld = {
    harness,
    pg,
    migrator,
    appClient,
    sequelize,
    get seed() {
      return harness.seed;
    },
    clock,
    cipher,
    jwt,
    google,
    adminIds,
    adminEmails,
    siteKeys,
    billing,
    exportStorage,
    get passwords() {
      return harness.passwords;
    },
    app,
    buildApp,
    panelToken(tenant, role) {
      const userId = userIdOf(tenant, role);
      return jwt.sign({ sub: userId, sid: sid(userId), tid: harness.seed[tenant].id, role });
    },
    forgedTenantToken(userOf, claimTenant) {
      const userId = harness.seed[userOf].ownerId;
      return jwt.sign({
        sub: userId,
        sid: sid(userId),
        tid: harness.seed[claimTenant].id,
        role: "owner",
      });
    },
    superadminToken() {
      const userId = harness.seed.superadminId;
      return jwt.sign({ sub: userId, sid: sid(userId), tid: null, role: "superadmin", mfa: true });
    },
    superadminTotp(offsetSteps = 0) {
      return harness.totp(offsetSteps);
    },
    signedHeaders(options) {
      const key =
        options.signWith === "none" ? randomBytes(24).toString("hex") : siteKeys[options.signWith];
      const timestamp = options.timestamp ?? Math.floor(clock.now().getTime() / 1000);
      const nonce = randomBytes(16).toString("hex");
      const signature = signSiteRequest(key, {
        method: options.method,
        url: options.url,
        timestamp,
        nonce,
        tenantId: options.declaredTenantId,
        body: options.body ?? "",
        clientIp: options.clientIp,
        userAgent: options.userAgent,
      });
      return {
        [SITE_HEADERS.tenantId]: options.declaredTenantId,
        [SITE_HEADERS.timestamp]: String(timestamp),
        [SITE_HEADERS.nonce]: nonce,
        [SITE_HEADERS.signature]: signature,
        ...(options.clientIp === undefined ? {} : { [SITE_HEADERS.clientIp]: options.clientIp }),
        ...(options.userAgent === undefined ? {} : { [SITE_HEADERS.userAgent]: options.userAgent }),
      };
    },
    async reset() {
      await harness.reset();
      billing.provider.reset();
      exportStorage.reset();
      await prepare();
    },
    async createUser(tenant, role) {
      userCounter += 1;
      const email = `extra-${tenant}-${userCounter}@example.com`;
      const { rows } = await migrator.query<{ id: string }>(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
         VALUES ($1,$2,$3,$3,$4,$5) RETURNING "id"`,
        [
          harness.seed[tenant].id,
          role,
          email,
          `Usuario extra ${tenant}${userCounter}`,
          `hash-de-prueba-extra-${userCounter}`,
        ],
      );
      sessions = await ensureSessions(migrator);
      return rows[0]!.id;
    },
    async stop() {
      await appClient.end().catch(() => undefined);
      await harness.close();
    },
  };
  return world;
}

/**
 * Estado completo de UN tenant leido como `migrator` (sin RLS): todas las filas de cada tabla con
 * `tenantId` mas su fila de `Tenant`. Se toma antes y despues de cada accion de A para probar que B no cambio.
 */
export type TenantSnapshot = Record<string, string[]>;

export async function snapshotTenant(migrator: Client, tenantId: string): Promise<TenantSnapshot> {
  const snapshot: TenantSnapshot = {};
  const tables = [...tenantColumnTables(), "Tenant"];
  for (const table of tables) {
    const column =
      MODEL_REGISTRY[table as keyof typeof MODEL_REGISTRY].scope === "tenant-identity"
        ? "id"
        : "tenantId";
    const { rows } = await migrator.query<{ row: string }>(
      `SELECT to_jsonb(t)::text AS row FROM "${table}" t WHERE "${column}" = $1 ORDER BY 1`,
      [tenantId],
    );
    snapshot[table] = rows.map((row) => row.row);
  }
  return snapshot;
}

/** Tablas cuyo contenido difiere entre dos fotos (vacio = B no cambio). */
export function diffSnapshots(before: TenantSnapshot, after: TenantSnapshot): string[] {
  const changed: string[] = [];
  for (const table of Object.keys(before)) {
    const a = before[table] ?? [];
    const b = after[table] ?? [];
    if (a.length !== b.length || a.some((row, index) => row !== b[index])) {
      changed.push(`${table} (${a.length} -> ${b.length} filas)`);
    }
  }
  return changed;
}
