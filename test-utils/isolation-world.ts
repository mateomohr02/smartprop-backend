import { randomBytes } from "node:crypto";
import type { UserRole } from "@smartprop/shared";
import type { Express } from "express";
import type { Client } from "pg";
import { pino } from "pino";
import type { Sequelize } from "sequelize";
import { createApp } from "../src/app.js";
import { MODEL_REGISTRY, tenantColumnTables } from "../src/db/tenant-models.js";
import { initModels } from "../src/db/models/index.js";
import { FakeClock } from "../src/shared/clock/index.js";
import { createAesGcmCipher, type Cipher } from "../src/shared/crypto/index.js";
import { createRouteRegistry, type RouteRegistry } from "../src/shared/http/route-registry.js";
import { createJwtService, type JwtService } from "../src/shared/jwt/index.js";
import {
  SITE_HEADERS,
  signSiteRequest,
  type FeatureGate,
} from "../src/shared/middlewares/index.js";
import { connectSequelize } from "./migrations.js";
import { startPostgres, type TestPostgres } from "./postgres.js";
import { seedTwoTenants, type SeedResult } from "./seed.js";

export type TenantKey = "a" | "b";
export type PanelRole = Extract<UserRole, "owner" | "admin" | "agent">;

/** Plan de prueba: todas las features habilitadas (la suite prueba aislamiento, no planes). */
const ALLOW_ALL_FEATURES: FeatureGate = { isEnabled: () => Promise.resolve(true) };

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
}

/**
 * El mundo de la suite de aislamiento: un Postgres real con RLS, dos tenants sembrados (A y B, cada uno
 * con owner, admin y agent), claves de sitio, tokens y la app de Express armada con el cableado real
 * (`createApp`). Todo lo aleatorio (claves, secretos) se genera en cada corrida: no hay secretos en el repo.
 */
export interface IsolationWorld {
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
  /** Arma una app nueva (y su registro) con el cableado de produccion mas rutas extra opcionales. */
  buildApp(extraRoutes?: (registry: RouteRegistry) => void): {
    app: Express;
    registry: RouteRegistry;
  };
  panelToken(tenant: TenantKey, role: PanelRole): string;
  /** Token de un usuario de `tenant` pero con el claim `tid` de OTRO tenant (token manipulado). */
  forgedTenantToken(userOf: TenantKey, claimTenant: TenantKey): string;
  superadminToken(): string;
  signedHeaders(options: SignOptions): Record<string, string>;
  stop(): Promise<void>;
}

export function tenantOf(world: Pick<IsolationWorld, "seed">, key: TenantKey) {
  return world.seed[key];
}

export async function startIsolationWorld(): Promise<IsolationWorld> {
  const pg = await startPostgres();
  const migrator = await pg.connect("migrator");
  const appClient = await pg.connect("app");
  const sequelize = connectSequelize(pg.appUri);
  initModels(sequelize);
  const seed = await seedTwoTenants(migrator);
  const clock = new FakeClock("2026-11-11T12:00:00Z");
  const cipher = createAesGcmCipher([randomBytes(32).toString("base64")]);
  const jwt = createJwtService({
    secrets: [randomBytes(32).toString("hex")],
    issuer: "smartprop-api",
    ttlSeconds: 900,
    clock,
  });
  const siteKeys: Record<TenantKey, string> = {
    a: randomBytes(24).toString("hex"),
    b: randomBytes(24).toString("hex"),
  };

  // Clave de sitio real (cifrada con el tenant como AAD). El trigger de Tenant solo deja tocar la clave
  // al superadmin: se siembra con ese rol, como lo haria el backoffice.
  for (const key of ["a", "b"] as const) {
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
  }

  // El seed trae owner y agent; el rol admin tambien existe en el panel.
  const adminIds = {} as Record<TenantKey, string>;
  const adminEmails = {} as Record<TenantKey, string>;
  for (const key of ["a", "b"] as const) {
    const email = `admin-${key}@example.com`;
    const { rows } = await migrator.query<{ id: string }>(
      `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
       VALUES ($1,'admin',$2,$2,$3,$4) RETURNING "id"`,
      [seed[key].id, email, `Usuario admin ${key}`, `hash-de-prueba-admin-${key}`],
    );
    adminIds[key] = rows[0]!.id;
    adminEmails[key] = email;
  }

  const world: IsolationWorld = {
    pg,
    migrator,
    appClient,
    sequelize,
    seed,
    clock,
    cipher,
    jwt,
    adminIds,
    adminEmails,
    siteKeys,
    buildApp(extraRoutes) {
      const registry = createRouteRegistry();
      const app = createApp({
        env: { NODE_ENV: "test", CORS_ORIGINS: [] },
        logger: pino({ level: "silent" }),
        clock,
        registry,
        security: {
          sequelize,
          jwt,
          cipher,
          siteSignatureToleranceSeconds: 60,
          featureGate: ALLOW_ALL_FEATURES,
        },
        ...(extraRoutes ? { extraRoutes } : {}),
      });
      return { app, registry };
    },
    panelToken(tenant, role) {
      const userId =
        role === "owner"
          ? seed[tenant].ownerId
          : role === "agent"
            ? seed[tenant].agentId
            : adminIds[tenant];
      return jwt.sign({ sub: userId, tid: seed[tenant].id, role });
    },
    forgedTenantToken(userOf, claimTenant) {
      return jwt.sign({ sub: seed[userOf].ownerId, tid: seed[claimTenant].id, role: "owner" });
    },
    superadminToken() {
      return jwt.sign({ sub: seed.superadminId, tid: null, role: "superadmin", mfa: true });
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
      });
      return {
        [SITE_HEADERS.tenantId]: options.declaredTenantId,
        [SITE_HEADERS.timestamp]: String(timestamp),
        [SITE_HEADERS.nonce]: nonce,
        [SITE_HEADERS.signature]: signature,
      };
    },
    async stop() {
      await sequelize.close().catch(() => undefined);
      await appClient.end().catch(() => undefined);
      await migrator.end().catch(() => undefined);
      await pg.stop();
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
