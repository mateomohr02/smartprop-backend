import { fileURLToPath } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";

/** Misma imagen que `docker-compose.test.yml` y que produccion (Railway). */
export const POSTGRES_IMAGE = "postgres:16";

/** Script de extensiones del Compose (unaccent, pg_trgm): se reutiliza para que ambos entornos coincidan. */
const EXTENSIONS_SQL = fileURLToPath(
  new URL("../../../infra/postgres/init/01-extensions.sql", import.meta.url),
);

export interface TestPostgres {
  /** URI de conexion como superusuario de la base de pruebas. */
  readonly connectionUri: string;
  /**
   * Abre un cliente nuevo ya conectado; el que llama lo cierra con `client.end()`.
   * TODO(M1-03): aceptar un rol (`app`, `migrator`, `readonly`) cuando existan los roles de DB,
   * para que la integracion y la suite de aislamiento corran con RLS activo (rol `app`).
   */
  connect(): Promise<Client>;
  /** Detiene y elimina el contenedor. Es idempotente. */
  stop(): Promise<void>;
}

/**
 * Levanta un Postgres 16 real y efimero (Testcontainers) con `unaccent` y `pg_trgm`.
 *
 * - Datos en tmpfs: rapido y sin residuos.
 * - Ryuk (de Testcontainers) elimina el contenedor aunque el proceso muera sin llamar a `stop()`.
 * - El primer uso descarga la imagen: por eso el timeout de arranque es generoso. Los hooks de
 *   `beforeAll` que llaman a esta funcion deben tener un `hookTimeout` acorde (ver la config).
 *
 * Uso tipico:
 *   let pg: TestPostgres;
 *   beforeAll(async () => { pg = await startPostgres(); });
 *   afterAll(async () => { await pg.stop(); });
 */
export async function startPostgres(): Promise<TestPostgres> {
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
  let stopped = false;

  return {
    connectionUri,
    async connect() {
      const client = new Client({ connectionString: connectionUri });
      await client.connect();
      return client;
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await container.stop({ remove: true, removeVolumes: true });
    },
  };
}
