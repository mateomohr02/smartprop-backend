import type { Client } from "pg";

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
export async function bootstrapRoles(client: Client, passwords: RolePasswords): Promise<void> {
  for (const [key, password] of Object.entries(passwords)) {
    if (password.length < MIN_ROLE_PASSWORD_LENGTH) {
      throw new Error(`La clave del rol ${key} es demasiado corta`);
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
        `${verb} ROLE ${q(role)} ${ROLE_ATTRIBUTES[key]} PASSWORD ${lit(passwords[key])}`,
      );
    }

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
