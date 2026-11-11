import type { Migration } from "../sql.js";

/** Tablas con columna `tenantId` y politica unica `tenant_isolation` (lectura y escritura). */
const TENANT_TABLES = [
  "User",
  "RefreshToken",
  "Invitation",
  "PasswordResetToken",
  "ErrorLog",
  "OutboxJob",
] as const;

const TENANT_EXPR = `NULLIF(current_setting('app.tenant_id', true), '')::uuid`;
const ROLE_EXPR = `current_setting('app.role', true)`;

/** Tablas que el superadmin puede LEER (D20). Nunca Contact, Lead, LeadActivity, Visit, Consent. */
const SUPERADMIN_READ_TABLES = ["ErrorLog", "OutboxJob", "AuditLog"] as const;

const ALL_TABLES = [...TENANT_TABLES, "AuditLog", "Tenant", "LoginRateLimit"] as const;

/**
 * Roles, privilegios y Row-Level Security (D18, D20) sobre las tablas existentes.
 * Toda tabla de tenant nueva debe habilitar `ENABLE` + `FORCE ROW LEVEL SECURITY` y su politica en la
 * misma migracion que la crea, y otorgar sus privilegios a `app` de forma explicita (sin default).
 */
export const migration: Migration = {
  name: "007-rls-and-grants",
  async up(run) {
    // Precondiciones: roles creados por `db:bootstrap` y migraciones corriendo como `migrator`.
    await run(`
      DO $$
      BEGIN
        IF current_user <> 'migrator' THEN
          RAISE EXCEPTION 'las migraciones deben correr con el rol migrator (actual: %)', current_user;
        END IF;
        IF (SELECT count(*) FROM pg_roles WHERE rolname IN ('migrator', 'app', 'readonly')) <> 3 THEN
          RAISE EXCEPTION 'faltan roles de base de datos: correr db:bootstrap antes de migrar';
        END IF;
        IF EXISTS (
          SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tableowner <> 'migrator'
        ) THEN
          RAISE EXCEPTION 'todas las tablas deben pertenecer a migrator';
        END IF;
      END $$;
    `);

    // Privilegios minimos. `app` no es dueño, y no recibe DROP, TRUNCATE, ALTER, REFERENCES ni TRIGGER.
    await run(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON
        ${[...TENANT_TABLES, "LoginRateLimit"].map((t) => `"${t}"`).join(", ")} TO app;
      -- La baja de un tenant es un cambio de estado, no un DELETE.
      GRANT SELECT, INSERT, UPDATE ON "Tenant" TO app;
      -- Registro de auditoria: solo se agrega y se lee.
      GRANT SELECT, INSERT ON "AuditLog" TO app;
      -- Ninguna funcion futura es ejecutable por PUBLIC salvo que su migracion lo otorgue.
      ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
    `);

    // Aislamiento por tenant: falla cerrado. Sin app.tenant_id, current_setting da nulo (o '' tras el
    // primer uso en la conexion) y NULLIF lo vuelve nulo: ninguna fila cumple la politica (SEC-10).
    for (const table of TENANT_TABLES) {
      await run(`
        ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;
        ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;
        CREATE POLICY tenant_isolation ON "${table}"
          USING ("tenantId" = ${TENANT_EXPR})
          WITH CHECK ("tenantId" = ${TENANT_EXPR});
      `);
    }

    // AuditLog: solo SELECT e INSERT (tambien a nivel de politica: no hay politica de UPDATE ni DELETE).
    await run(`
      ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "AuditLog" FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation_select ON "AuditLog" FOR SELECT
        USING ("tenantId" = ${TENANT_EXPR});
      CREATE POLICY tenant_isolation_insert ON "AuditLog" FOR INSERT
        WITH CHECK ("tenantId" = ${TENANT_EXPR});
    `);

    // Tenant no tiene `tenantId`: el tenant ve y actualiza solo su propia fila (id = app.tenant_id).
    // Crear y borrar tenants es del superadmin (D20); el job de suscripciones cambia `status`
    // dentro de la transaccion del tenant.
    await run(`
      ALTER TABLE "Tenant" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "Tenant" FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation_select ON "Tenant" FOR SELECT
        USING ("id" = ${TENANT_EXPR});
      CREATE POLICY tenant_isolation_update ON "Tenant" FOR UPDATE
        USING ("id" = ${TENANT_EXPR})
        WITH CHECK ("id" = ${TENANT_EXPR});
      -- D20: superadmin lee y escribe Tenant.
      CREATE POLICY superadmin_all ON "Tenant" FOR ALL
        USING (${ROLE_EXPR} = 'superadmin')
        WITH CHECK (${ROLE_EXPR} = 'superadmin');
      -- D20: los jobs 'system' solo listan Tenant (y Subscription cuando exista) para saber donde trabajar.
      CREATE POLICY system_read ON "Tenant" FOR SELECT
        USING (${ROLE_EXPR} = 'system');
    `);

    // D20: lectura de superadmin sobre las tablas de infraestructura que el backoffice necesita.
    for (const table of SUPERADMIN_READ_TABLES) {
      await run(`
        CREATE POLICY superadmin_read ON "${table}" FOR SELECT
          USING (${ROLE_EXPR} = 'superadmin');
      `);
    }
    // `LoginRateLimit` es global (solo hashes): sin RLS, decision documentada en modelo-datos.md.
  },

  async down(run) {
    for (const table of SUPERADMIN_READ_TABLES) {
      await run(`DROP POLICY IF EXISTS superadmin_read ON "${table}";`);
    }
    await run(`
      DROP POLICY IF EXISTS system_read ON "Tenant";
      DROP POLICY IF EXISTS superadmin_all ON "Tenant";
      DROP POLICY IF EXISTS tenant_isolation_update ON "Tenant";
      DROP POLICY IF EXISTS tenant_isolation_select ON "Tenant";
      ALTER TABLE "Tenant" NO FORCE ROW LEVEL SECURITY;
      ALTER TABLE "Tenant" DISABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS tenant_isolation_insert ON "AuditLog";
      DROP POLICY IF EXISTS tenant_isolation_select ON "AuditLog";
      ALTER TABLE "AuditLog" NO FORCE ROW LEVEL SECURITY;
      ALTER TABLE "AuditLog" DISABLE ROW LEVEL SECURITY;
    `);
    for (const table of TENANT_TABLES) {
      await run(`
        DROP POLICY IF EXISTS tenant_isolation ON "${table}";
        ALTER TABLE "${table}" NO FORCE ROW LEVEL SECURITY;
        ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY;
      `);
    }
    await run(`
      REVOKE ALL ON ${ALL_TABLES.map((t) => `"${t}"`).join(", ")} FROM app;
      ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
    `);
  },
};
