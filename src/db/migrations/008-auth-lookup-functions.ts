import type { Migration } from "../sql.js";

/**
 * Las cinco funciones SECURITY DEFINER de la D20 ampliada: unicas excepciones a RLS. Cada una busca UNA
 * fila por igualdad exacta sobre una clave unica, devuelve solo las columnas necesarias y no escribe.
 * Agregar otra exige una decision nueva y revision de seguridad (SEC-13 lo verifica por catalogo).
 *
 * - Dueño `migrator` (BYPASSRLS): las tablas tienen FORCE RLS, por eso el dueño necesita ese atributo.
 * - `search_path` fijo (`pg_catalog, pg_temp`) y objetos calificados con `public.`: sin eso una funcion
 *   SECURITY DEFINER se puede secuestrar creando objetos homonimos en otro esquema.
 * - Parametros de entrada vacios o nulos no devuelven nada; sin LIKE, rangos ni comodines.
 * - REVOKE ALL FROM PUBLIC y GRANT EXECUTE solo a `app`.
 */
interface LookupFunction {
  readonly name: string;
  readonly argument: string;
  readonly returns: string;
  readonly body: string;
}

const FUNCTIONS: readonly LookupFunction[] = [
  {
    name: "auth_lookup_user_by_email",
    argument: "p_email_norm text",
    returns: "id uuid, tenant_id uuid, role text, password_hash text, requires_totp boolean",
    body: `
      SELECT u."id", u."tenantId", u."role", u."passwordHash", (u."role" = 'superadmin')
      FROM public."User" u
      WHERE p_email_norm IS NOT NULL AND p_email_norm <> ''
        AND u."emailNorm" = p_email_norm AND u."isActive" = true
      LIMIT 1`,
  },
  {
    name: "auth_lookup_refresh_token",
    argument: "p_token_hash text",
    returns:
      "id uuid, user_id uuid, tenant_id uuid, expires_at timestamptz, revoked_at timestamptz",
    body: `
      SELECT t."id", t."userId", t."tenantId", t."expiresAt", t."revokedAt"
      FROM public."RefreshToken" t
      WHERE p_token_hash IS NOT NULL AND p_token_hash <> '' AND t."tokenHash" = p_token_hash
      LIMIT 1`,
  },
  {
    name: "auth_lookup_invitation",
    argument: "p_token_hash text",
    returns:
      "id uuid, tenant_id uuid, email_norm text, role text, expires_at timestamptz, accepted_at timestamptz",
    body: `
      SELECT i."id", i."tenantId", i."emailNorm", i."role", i."expiresAt", i."acceptedAt"
      FROM public."Invitation" i
      WHERE p_token_hash IS NOT NULL AND p_token_hash <> '' AND i."tokenHash" = p_token_hash
      LIMIT 1`,
  },
  {
    name: "auth_lookup_password_reset",
    argument: "p_token_hash text",
    returns: "id uuid, user_id uuid, tenant_id uuid, expires_at timestamptz, used_at timestamptz",
    body: `
      SELECT r."id", r."userId", r."tenantId", r."expiresAt", r."usedAt"
      FROM public."PasswordResetToken" r
      WHERE p_token_hash IS NOT NULL AND p_token_hash <> '' AND r."tokenHash" = p_token_hash
      LIMIT 1`,
  },
  {
    name: "site_lookup_key",
    argument: "p_tenant_id uuid",
    returns: "site_api_key_enc text, status text",
    body: `
      SELECT t."siteApiKeyEnc", t."status"
      FROM public."Tenant" t
      WHERE p_tenant_id IS NOT NULL AND t."id" = p_tenant_id
      LIMIT 1`,
  },
];

export const LOOKUP_FUNCTION_NAMES: readonly string[] = FUNCTIONS.map((fn) => fn.name);

export const migration: Migration = {
  name: "008-auth-lookup-functions",
  async up(run) {
    for (const fn of FUNCTIONS) {
      const signature = `${fn.name}(${fn.argument.split(" ")[1]})`;
      await run(`
        CREATE FUNCTION ${fn.name}(${fn.argument})
        RETURNS TABLE (${fn.returns})
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        AS $fn$${fn.body}
        $fn$;
        ALTER FUNCTION ${signature} OWNER TO migrator;
        REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION ${signature} TO app;
      `);
    }
  },
  async down(run) {
    for (const fn of FUNCTIONS) {
      await run(`DROP FUNCTION IF EXISTS ${fn.name}(${fn.argument.split(" ")[1]});`);
    }
  },
};
