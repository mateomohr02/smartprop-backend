import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import type { Client } from "pg";

/** Extensiones que exige la migracion 013 (busqueda sin tildes y tolerante a tipeo). */
export const REQUIRED_EXTENSIONS = ["unaccent", "pg_trgm"] as const;

/**
 * Instala las extensiones que las migraciones necesitan, con el usuario que corre el bootstrap (superusuario o duenio de
 * la base: ambas son extensiones de confianza desde PostgreSQL 13). Idempotente. Va ANTES de la primera migracion; el
 * migrator no puede instalarlas.
 */
export async function installRequiredExtensions(client: Client): Promise<void> {
  for (const extension of REQUIRED_EXTENSIONS) {
    await client.query(`CREATE EXTENSION IF NOT EXISTS ${extension}`);
  }
}

/** Roles de base de datos (D18, D20). Se crean con `bootstrapRoles` (superusuario), nunca desde una migracion. */
export const DB_ROLES = {
  /** Dueño de las tablas y de las funciones SECURITY DEFINER; solo lo usan las migraciones. */
  migrator: "migrator",
  /** API y worker. No es dueño, no tiene BYPASSRLS, no puede DROP/TRUNCATE/ALTER. */
  app: "app",
  /** Soporte: consultas sobre vistas sin datos personales (no hay ninguna en el MVP-A: sin acceso a tablas). */
  readonly: "readonly",
} as const;

export interface RolePasswords {
  migrator: string;
  app: string;
  readonly: string;
}

export const MIN_ROLE_PASSWORD_LENGTH = 16;

export interface BootstrapOptions {
  /** `idle_in_transaction_session_timeout` del rol `app` (ms): corta transacciones colgadas. */
  idleInTransactionTimeoutMs?: number;
  /** `statement_timeout` del rol `app` (ms). */
  statementTimeoutMs?: number;
}

export const DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS = 30_000;
export const DEFAULT_STATEMENT_TIMEOUT_MS = 15_000;

const SCRAM_ITERATIONS = 4096;
const PRINTABLE_ASCII = /^[!-~]+$/;

/**
 * Verificador SCRAM-SHA-256 calculado del lado del cliente (RFC 5802 / formato de Postgres): la clave en
 * claro nunca viaja en `CREATE/ALTER ROLE` (ni queda en el log de sentencias del servidor). Solo ASCII
 * imprimible: no se implementa SASLprep.
 */
export function scramSha256Verifier(
  password: string,
  salt: Buffer = randomBytes(16),
  iterations: number = SCRAM_ITERATIONS,
): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** Atributos de cada rol. `migrator` es el unico con BYPASSRLS (ver el comentario mas abajo). */
const ROLE_ATTRIBUTES: Record<keyof typeof DB_ROLES, string> = {
  // BYPASSRLS en `migrator`: las tablas tienen FORCE RLS, asi que ni el dueño las lee sin politica.
  // Las cinco funciones SECURITY DEFINER (D20 ampliada) corren con los privilegios de su dueño y
  // necesitan leer una fila antes de conocer el tenant. Este rol nunca se usa en runtime.
  migrator: "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS",
  app: "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
  readonly: "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
};

/**
 * Crea (o actualiza la clave de) los tres roles y fija los permisos a nivel de base y de esquema.
 * Idempotente. Debe correr con un superusuario ANTES de las migraciones. Los permisos sobre cada
 * tabla y funcion los otorga la migracion que las crea (por defecto no hay ninguno).
 *
 * El `client` ya viene conectado; las claves se escapan con el cliente de `pg` (los comandos de
 * utilidad de Postgres no admiten parametros).
 */
export async function bootstrapRoles(
  client: Client,
  passwords: RolePasswords,
  options: BootstrapOptions = {},
): Promise<void> {
  for (const [key, password] of Object.entries(passwords)) {
    if (password.length < MIN_ROLE_PASSWORD_LENGTH) {
      throw new Error(`La clave del rol ${key} es demasiado corta`);
    }
    if (!PRINTABLE_ASCII.test(password)) {
      throw new Error(`La clave del rol ${key} debe ser ASCII imprimible sin espacios`);
    }
  }
  const idleMs = options.idleInTransactionTimeoutMs ?? DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS;
  const statementMs = options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  for (const ms of [idleMs, statementMs]) {
    if (!Number.isInteger(ms) || ms < 1) {
      throw new Error("Los timeouts deben ser enteros positivos (ms)");
    }
  }
  const q = (identifier: string): string => client.escapeIdentifier(identifier);
  const lit = (value: string): string => client.escapeLiteral(value);

  await client.query("BEGIN");
  try {
    for (const key of Object.keys(DB_ROLES) as (keyof typeof DB_ROLES)[]) {
      const role = DB_ROLES[key];
      const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
      const verb = exists.rowCount ? "ALTER" : "CREATE";
      await client.query(
        `${verb} ROLE ${q(role)} ${ROLE_ATTRIBUTES[key]} PASSWORD ${lit(scramSha256Verifier(passwords[key]))}`,
      );
    }

    // Limites de la API y el worker (rol `app`): no se heredan de la config del servidor.
    await client.query(`
      ALTER ROLE app SET idle_in_transaction_session_timeout = ${idleMs};
      ALTER ROLE app SET statement_timeout = ${statementMs};
    `);

    const { rows } = await client.query<{ name: string }>("SELECT current_database() AS name");
    const db = q(rows[0]!.name);
    await client.query(`
      REVOKE ALL ON DATABASE ${db} FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${db} TO migrator, app, readonly;
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT USAGE ON SCHEMA public TO app, readonly;
      GRANT USAGE, CREATE ON SCHEMA public TO migrator;
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
