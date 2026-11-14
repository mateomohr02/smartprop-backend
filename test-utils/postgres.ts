import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";
import { bootstrapRoles, type RolePasswords } from "../src/db/roles.js";
import { ensureTestMetricPartitions } from "./metric-partitions.js";
import { connectSequelize, migrateUp } from "./migrations.js";
import { stopContainer } from "./stop-container.js";

/** Misma imagen que `docker-compose.test.yml` y que produccion (Railway). */
export const POSTGRES_IMAGE = "postgres:16";

/** Script de extensiones del Compose (unaccent, pg_trgm): se reutiliza para que ambos entornos coincidan. */
const EXTENSIONS_SQL = fileURLToPath(
  new URL("../../../infra/postgres/init/01-extensions.sql", import.meta.url),
);

export type TestRole = "superuser" | "migrator" | "app" | "readonly";

export interface StartPostgresOptions {
  /** Aplica las migraciones como `migrator` al arrancar (por defecto, si). */
  migrate?: boolean;
  /**
   * Particiones diarias de `MetricEvent` a crear ademas de las de la migracion 020 (que parte del dia real de
   * la corrida). Solo las pruebas que usan un reloj falso en noviembre de 2026 las necesitan: crearlas en todas
   * las pruebas agrega DDL a cada contenedor sin que nadie lo use.
   */
  metricPartitions?: { from: string; to: string };
}

export interface TestPostgres {
  /** URI del superusuario del contenedor: SOLO para el bootstrap y la limpieza. Nunca para aserciones. */
  readonly connectionUri: string;
  /** URI del rol `app` (RLS activo): la que usan las pruebas de integracion y de aislamiento. */
  readonly appUri: string;
  /** URI del rol `migrator` (dueño de las tablas, BYPASSRLS): migraciones y siembra de datos. */
  readonly migratorUri: string;
  /** URI del rol `readonly`. */
  readonly readonlyUri: string;
  /** Claves aleatorias de los roles de esta corrida (para repetir el bootstrap en pruebas). */
  readonly rolePasswords: RolePasswords;
  /** Abre un cliente nuevo (por defecto como `app`) ya conectado; el que llama lo cierra con `end()`. */
  connect(role?: TestRole): Promise<Client>;
  /** Detiene y elimina el contenedor. Es idempotente. */
  stop(): Promise<void>;
}

function uriFor(baseUri: string, user: string, password: string): string {
  const url = new URL(baseUri);
  url.username = user;
  url.password = password;
  return url.toString();
}

/** Claves de prueba, distintas en cada corrida: no hay secretos en el repo. */
function randomPasswords(): RolePasswords {
  const make = (): string => randomBytes(18).toString("hex");
  return { migrator: make(), app: make(), readonly: make() };
}

/**
 * Levanta un Postgres 16 real y efimero (Testcontainers) con `unaccent` y `pg_trgm`, crea los roles
 * (`bootstrapRoles`, como superusuario) y aplica las migraciones como `migrator`.
 *
 * - Datos en tmpfs: rapido y sin residuos.
 * - Ryuk (de Testcontainers) elimina el contenedor aunque el proceso muera sin llamar a `stop()`.
 * - El primer uso descarga la imagen: por eso el timeout de arranque es generoso. Los hooks de
 *   `beforeAll` que llaman a esta funcion deben tener un `hookTimeout` acorde (ver la config).
 *
 * Las aserciones de aislamiento se hacen SIEMPRE como `app` (`appUri` / `connect()`).
 *
 * Uso tipico:
 *   let pg: TestPostgres;
 *   beforeAll(async () => { pg = await startPostgres(); });
 *   afterAll(async () => { await pg.stop(); });
 */
export async function startPostgres(options: StartPostgresOptions = {}): Promise<TestPostgres> {
  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer(POSTGRES_IMAGE)
    .withDatabase("smartprop_test")
    .withUsername("smartprop")
    .withPassword("test-only-password")
    .withTmpFs({ "/var/lib/postgresql/data": "rw" })
    .withCommand(["postgres", "-c", "fsync=off", "-c", "synchronous_commit=off"])
    .withCopyFilesToContainer([
      { source: EXTENSIONS_SQL, target: "/docker-entrypoint-initdb.d/01-extensions.sql" },
    ])
    .withStartupTimeout(180_000)
    .start();

  const connectionUri = container.getConnectionUri();
  const passwords = randomPasswords();
  const appUri = uriFor(connectionUri, "app", passwords.app);
  const migratorUri = uriFor(connectionUri, "migrator", passwords.migrator);
  const readonlyUri = uriFor(connectionUri, "readonly", passwords.readonly);
  let stopped = false;

  const instance: TestPostgres = {
    connectionUri,
    appUri,
    migratorUri,
    readonlyUri,
    rolePasswords: passwords,
    async connect(role = "app") {
      const uri = {
        superuser: connectionUri,
        migrator: migratorUri,
        app: appUri,
        readonly: readonlyUri,
      }[role];
      const client = new Client({ connectionString: uri });
      await client.connect();
      return client;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await stopContainer(container);
    },
  };

  try {
    const admin = await instance.connect("superuser");
    try {
      await bootstrapRoles(admin, passwords);
    } finally {
      await admin.end();
    }
    if (options.migrate ?? true) {
      const sequelize = connectSequelize(migratorUri);
      try {
        await migrateUp(sequelize);
      } finally {
        await sequelize.close();
      }
      if (options.metricPartitions) {
        // El rol dueño es el unico con DDL: las crea el, igual que el job `metrics-partitions`.
        await ensureTestMetricPartitions(
          instance,
          options.metricPartitions.from,
          options.metricPartitions.to,
        );
      }
    }
  } catch (error) {
    await instance.stop();
    throw error;
  }
  return instance;
}
