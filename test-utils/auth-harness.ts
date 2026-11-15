import { randomBytes } from "node:crypto";
import type { Client } from "pg";
import { pino } from "pino";
import type { Sequelize } from "sequelize";
import type request from "supertest";
import { createApp, type AppDeps, type SecurityDeps } from "../src/app.js";
import { initModels } from "../src/db/models/index.js";
import { resolveAuthConfig, type AuthConfig } from "../src/modules/auth/auth.config.js";
import { COOKIE_NAMES } from "../src/modules/auth/cookies.js";
import {
  createCredentialsService,
  type CredentialsService,
} from "../src/modules/auth/credentials.service.js";
import { FakeClock } from "../src/shared/clock/index.js";
import {
  createAesGcmCipher,
  encodeBase32,
  hashPassword,
  totpAad,
  totpCode,
  totpStep,
  type Cipher,
} from "../src/shared/crypto/index.js";
import { FakeMediaStorage, type MediaStorage } from "../src/integrations/cloudinary/index.js";
import type { MediaConfig } from "../src/modules/media/media.config.js";
import { requireSession } from "../src/shared/http/locals.js";
import { createRouteRegistry, type RouteRegistry } from "../src/shared/http/route-registry.js";
import { sendResponse } from "../src/shared/http/sendResponse.js";
import {
  createChallengeService,
  createJwtService,
  type ChallengeService,
  type JwtService,
} from "../src/shared/jwt/index.js";
import { createRateLimiter, type RateLimiter } from "../src/shared/ratelimit/index.js";
import { connectSequelize } from "./migrations.js";
import { startPostgres, type TestPostgres } from "./postgres.js";
import { seedTwoTenants, type SeedResult } from "./seed.js";

export const PANEL_ORIGIN = "http://panel.test";
/** Costo bajo SOLO en las pruebas (la suite hace cientos de logins); el valor por defecto de produccion es 12. */
export const TEST_BCRYPT_COST = 4;

export interface ParsedCookie {
  value: string;
  attrs: string[];
  raw: string;
}

/** Cookies de un `Set-Cookie` (supertest los entrega como arreglo). */
export function parseSetCookies(res: request.Response): Record<string, ParsedCookie> {
  const raw = res.headers["set-cookie"] as unknown as string[] | undefined;
  const out: Record<string, ParsedCookie> = {};
  for (const line of raw ?? []) {
    const [pair = "", ...attrs] = line.split(";").map((part) => part.trim());
    const index = pair.indexOf("=");
    out[pair.slice(0, index)] = { value: pair.slice(index + 1), attrs, raw: line };
  }
  return out;
}

/** Header `Cookie` como lo mandaria el servidor de SmartProp. */
export function cookieHeader(values: Partial<Record<keyof typeof COOKIE_NAMES, string>>): string {
  return Object.entries(values)
    .map(([kind, value]) => `${COOKIE_NAMES[kind as keyof typeof COOKIE_NAMES]}=${value}`)
    .join("; ");
}

export interface Credentials {
  email: string;
  password: string;
}

export interface AuthHarness {
  pg: TestPostgres;
  migrator: Client;
  sequelize: Sequelize;
  app: ReturnType<typeof createApp>;
  /** Otra instancia de la app sobre la misma base (p. ej. con otro TRUST_PROXY_HOPS). */
  build(
    env?: { TRUST_PROXY_HOPS?: number },
    moreRoutes?: (registry: RouteRegistry) => void,
    securityExtra?: Partial<SecurityDeps>,
    appExtra?: Pick<AppDeps, "errorLog">,
  ): {
    app: ReturnType<typeof createApp>;
    registry: RouteRegistry;
  };
  registry: RouteRegistry;
  clock: FakeClock;
  cipher: Cipher;
  jwt: JwtService;
  challenge: ChallengeService;
  limiter: RateLimiter;
  /** Cloudinary falso en memoria que usan las rutas de medios (M3-04). `reset()` lo vacia. */
  mediaStorage: FakeMediaStorage;
  credentials: CredentialsService;
  seed: SeedResult;
  /** Contrasenas en claro de los usuarios sembrados (generadas en cada corrida). */
  passwords: {
    ownerA: Credentials;
    agentA: Credentials;
    ownerB: Credentials;
    agentB: Credentials;
    root: Credentials;
  };
  /** Secreto TOTP del superadmin (bytes). */
  totpSecret: Buffer;
  /** Codigo TOTP valido para el instante actual del reloj (o desplazado `offsetSteps` pasos). */
  totp(offsetSteps?: number): string;
  /** Deja la base como recien sembrada (otros ids) y los contadores en cero. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

const TRUNCATE = `TRUNCATE "Tenant", "LoginRateLimit", "ErrorLog", "OutboxJob", "AuditLog" CASCADE`;

export async function startAuthHarness(
  options: {
    config?: Partial<AuthConfig>;
    rateLimitSalt?: string;
    /** Vida del desafio de 2FA (por defecto 300 s, como en produccion). */
    challengeTtlSeconds?: number;
    /** Ajustes del modulo de medios (tope por inmueble, rate limits). */
    media?: Partial<MediaConfig>;
    /** Reemplaza el almacen de medios que usa la API (por defecto, el falso en memoria). `mediaStorage` sigue siendo el falso. */
    storage?: MediaStorage;
    /** Pool de la API (por defecto 3: chico a proposito, para que las pruebas de concurrencia lo superen). */
    poolMax?: number;
    /** Espera maxima por una conexion del pool (ms). */
    acquireMs?: number;
    /** Tamano del pool APARTE del rate limit (por defecto 2). */
    rateLimitPoolMax?: number;
    /**
     * SOLO para el control negativo de M3-08: el limitador comparte el pool de las transacciones, como antes del
     * arreglo (con N requests en vuelo = pool, espera circular). Por defecto el pool es aparte, como en `server.ts`.
     */
    sharedRateLimitPool?: boolean;
    /**
     * Particiones diarias de `MetricEvent` extra (el reloj falso del arnes es 2026-11-11; la migracion 020 solo cubre
     * desde el dia real). Solo las pruebas que ingestan o siembran metricas en esa fecha las piden.
     */
    metricPartitions?: { from: string; to: string };
  } = {},
): Promise<AuthHarness> {
  const pg = await startPostgres(
    options.metricPartitions ? { metricPartitions: options.metricPartitions } : {},
  );
  const migrator = await pg.connect("migrator");
  const poolOptions = {
    ...(options.poolMax !== undefined ? { poolMax: options.poolMax } : {}),
    ...(options.acquireMs !== undefined ? { acquireMs: options.acquireMs } : {}),
  };
  const sequelize = connectSequelize(pg.appUri, poolOptions);
  initModels(sequelize);
  // Igual que `server.ts`: los contadores del rate limit usan un pool aparte (M3-08).
  const rateLimitSequelize = options.sharedRateLimitPool
    ? sequelize
    : connectSequelize(pg.appUri, { ...poolOptions, poolMax: options.rateLimitPoolMax ?? 2 });

  const clock = new FakeClock("2026-11-11T12:00:00Z");
  const jwtSecret = randomBytes(48).toString("base64");
  const salt = options.rateLimitSalt ?? randomBytes(24).toString("hex");
  const cipher = createAesGcmCipher([randomBytes(32).toString("base64")]);
  const jwt = createJwtService({
    secrets: [jwtSecret],
    issuer: "smartprop-api",
    ttlSeconds: 900,
    clock,
  });
  const limiter = createRateLimiter({ sequelize: rateLimitSequelize, salt, clock });
  const mediaStorage = new FakeMediaStorage();
  const config: Partial<AuthConfig> = {
    bcryptCost: TEST_BCRYPT_COST,
    forgotMinDurationMs: 0,
    allowedOrigins: [PANEL_ORIGIN],
    ...options.config,
  };
  const challenge = createChallengeService({
    secrets: [jwtSecret],
    ttlSeconds: options.challengeTtlSeconds ?? 300,
    clock,
  });
  const build = (
    envExtra: { TRUST_PROXY_HOPS?: number } = {},
    moreRoutes?: (registry: RouteRegistry) => void,
    securityExtra: Partial<SecurityDeps> = {},
    appExtra: Pick<AppDeps, "errorLog"> = {},
  ) => {
    const registry = createRouteRegistry();
    const app = createApp({
      env: { NODE_ENV: "test", CORS_ORIGINS: [PANEL_ORIGIN], ...envExtra },
      logger: pino({ level: "silent" }),
      clock,
      registry,
      rateLimiter: limiter,
      ...appExtra,
      security: {
        sequelize,
        jwt,
        challenge,
        cipher,
        rateLimitSalt: salt,
        auth: config,
        media: {
          storage: options.storage ?? mediaStorage,
          ...(options.media ? { config: options.media } : {}),
        },
        ...securityExtra,
      },
      // Rutas de sondeo para probar `authenticate` (sesion viva, rol, audiencia) de punta a punta.
      extraRoutes: (r) => {
        const who = (_req: unknown, res: Parameters<typeof requireSession>[0]) => {
          const { userId, role, tenantId, sid } = requireSession(res);
          sendResponse(res, 200, { userId, role, tenantId, sid });
        };
        r.defineRoute({ method: "get", path: "/api/v1/ping", surface: "panel", handler: who });
        r.defineRoute({
          method: "get",
          path: "/api/v1/admin/ping",
          surface: "admin",
          handler: who,
        });
        moreRoutes?.(r);
      },
    });
    return { app, registry };
  };
  const { app, registry } = build();
  const credentials = createCredentialsService({
    sequelize,
    clock,
    config: resolveAuthConfig(config),
  });

  const totpSecret = randomBytes(20);
  const makePassword = (): string => `${randomBytes(9).toString("base64url")}aA1`;

  const harness = {
    pg,
    migrator,
    sequelize,
    app,
    registry,
    build,
    clock,
    cipher,
    jwt,
    challenge,
    limiter,
    mediaStorage,
    credentials,
    totpSecret,
    totp: (offsetSteps = 0) => totpCode(totpSecret, totpStep(clock.now().getTime()) + offsetSteps),
  } as AuthHarness;

  harness.reset = async () => {
    mediaStorage.reset();
    await migrator.query(TRUNCATE);
    harness.seed = await seedTwoTenants(migrator);
    // Clean slate de sesiones: ningun refresh sembrado (sus valores en claro no se conocen).
    await migrator.query(`DELETE FROM "RefreshToken"`);
    const { seed } = harness;
    harness.passwords = {
      ownerA: { email: seed.a.ownerEmail, password: makePassword() },
      agentA: { email: seed.a.agentEmail, password: makePassword() },
      ownerB: { email: seed.b.ownerEmail, password: makePassword() },
      agentB: { email: seed.b.agentEmail, password: makePassword() },
      root: { email: seed.superadminEmail, password: makePassword() },
    };
    for (const credential of Object.values(harness.passwords)) {
      await migrator.query(`UPDATE "User" SET "passwordHash" = $1 WHERE "emailNorm" = $2`, [
        await hashPassword(credential.password, TEST_BCRYPT_COST),
        credential.email,
      ]);
    }
    await migrator.query(`UPDATE "User" SET "totpSecretEnc" = $1 WHERE "id" = $2`, [
      cipher.encrypt(encodeBase32(totpSecret), totpAad(seed.superadminId)),
      seed.superadminId,
    ]);
    clock.set("2026-11-11T12:00:00Z");
  };
  harness.close = async () => {
    await sequelize.close();
    if (rateLimitSequelize !== sequelize) await rateLimitSequelize.close();
    await migrator.end();
    await pg.stop();
  };

  await harness.reset();
  return harness;
}

/** Cuerpo de login con las credenciales dadas. */
export const loginBody = (credential: Credentials): { email: string; password: string } => ({
  email: credential.email,
  password: credential.password,
});
