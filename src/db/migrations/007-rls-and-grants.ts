import {
  AUDIT_TENANT_EXPR,
  ROLE_EXPR,
  tenantIsolationCondition,
  tenantIsolationPolicy,
  USER_EXPR,
} from "../rls.js";
import type { Migration } from "../sql.js";

/** Tablas con columna `tenantId` y politica `tenant_isolation` (lectura y escritura). */
const TENANT_TABLES = [
  "User",
  "RefreshToken",
  "Invitation",
  "PasswordResetToken",
  "ErrorLog",
  "OutboxJob",
] as const;

/** Tablas que el superadmin puede LEER (D20). Nunca Contact, Lead, LeadActivity, Visit, Consent. */
const SUPERADMIN_READ_TABLES = ["ErrorLog", "OutboxJob", "AuditLog"] as const;

/** Tablas donde `system` y `superadmin` pueden INSERTAR filas sin tenant (ampliacion de D20). */
const NULL_INSERT_TABLES = ["AuditLog", "ErrorLog", "OutboxJob"] as const;

const ALL_TABLES = [...TENANT_TABLES, "AuditLog", "Tenant", "LoginRateLimit"] as const;

/** Columnas de `Tenant` que puede editar un contexto de tenant; el resto es solo del superadmin. */
const TENANT_EDITABLE_COLUMNS = ["legalName", "cuit", "brokerLicense", "updatedAt"] as const;

const SUPERADMIN_SELF_USER = `"tenantId" IS NULL AND ${ROLE_EXPR} = 'superadmin' AND "id" = ${USER_EXPR}`;
const SUPERADMIN_SELF_TOKEN = `"tenantId" IS NULL AND ${ROLE_EXPR} = 'superadmin' AND "userId" = ${USER_EXPR}`;

/**
 * Roles, privilegios y Row-Level Security (D18, D20) sobre las tablas existentes.
 * Toda tabla de tenant nueva debe habilitar `ENABLE` + `FORCE ROW LEVEL SECURITY` y su politica en la
 * misma migracion que la crea (`tenantIsolationPolicy`), y otorgar sus privilegios a `app` de forma
 * explicita (sin default).
 */
export const migration: Migration = {
  name: "007-rls-and-grants",
  async up(run) {
    // Precondiciones: roles creados por `db:bootstrap`, migraciones como `migrator` y base endurecida.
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
        -- PUBLIC no puede crear objetos en el esquema public ni conectarse/crear en la base.
        IF EXISTS (
          SELECT 1 FROM pg_namespace n,
            LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a
          WHERE n.nspname = 'public' AND a.grantee = 0 AND a.privilege_type = 'CREATE'
        ) THEN
          RAISE EXCEPTION 'PUBLIC tiene CREATE en el esquema public: correr db:bootstrap';
        END IF;
        IF EXISTS (
          SELECT 1 FROM pg_database d,
            LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) a
          WHERE d.datname = current_database() AND a.grantee = 0
            AND a.privilege_type IN ('CONNECT', 'CREATE', 'TEMPORARY')
        ) THEN
          RAISE EXCEPTION 'PUBLIC tiene CONNECT/CREATE/TEMPORARY en la base: correr db:bootstrap';
        END IF;
      END $$;
    `);

    // Privilegios minimos. `app` no es dueño, y no recibe DROP, TRUNCATE, ALTER, REFERENCES ni TRIGGER.
    await run(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON
        ${[...TENANT_TABLES, "LoginRateLimit"].map((t) => `"${t}"`).join(", ")} TO app;
      -- Crear y editar tenants es del superadmin; la baja es un cambio de estado, no un DELETE.
      -- UPDATE se otorga a nivel de tabla porque el privilegio es por rol y el superadmin tambien usa
      -- 'app'; las columnas que puede tocar cada contexto las impone el trigger tenant_protect_columns.
      GRANT SELECT, INSERT, UPDATE ON "Tenant" TO app;
      -- Registro de auditoria: solo se agrega y se lee.
      GRANT SELECT, INSERT ON "AuditLog" TO app;
      -- Ninguna funcion futura es ejecutable por PUBLIC salvo que su migracion lo otorgue.
      ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
    `);

    // Aislamiento por tenant: falla cerrado (SEC-10) y solo para el contexto de tenant plano.
    for (const table of TENANT_TABLES) await run(tenantIsolationPolicy(table));

    // AuditLog: solo SELECT e INSERT (tambien a nivel de politica: no hay politica de UPDATE ni DELETE).
    await run(`
      ALTER TABLE "AuditLog" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "AuditLog" FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation_select ON "AuditLog" FOR SELECT
        USING (${tenantIsolationCondition()});
      CREATE POLICY tenant_isolation_insert ON "AuditLog" FOR INSERT
        WITH CHECK (${tenantIsolationCondition()});
      -- El superadmin NUNCA fija app.tenant_id: registra la auditoria de un tenant con un GUC aparte,
      -- que solo esta politica de INSERT consulta.
      CREATE POLICY superadmin_audit_insert ON "AuditLog" FOR INSERT
        WITH CHECK (${ROLE_EXPR} = 'superadmin' AND "tenantId" = ${AUDIT_TENANT_EXPR});
    `);

    // Tenant no tiene `tenantId`: el tenant ve y actualiza solo su propia fila (id = app.tenant_id).
    await run(`
      ALTER TABLE "Tenant" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "Tenant" FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_isolation_select ON "Tenant" FOR SELECT
        USING (${tenantIsolationCondition("id")});
      CREATE POLICY tenant_isolation_update ON "Tenant" FOR UPDATE
        USING (${tenantIsolationCondition("id")})
        WITH CHECK (${tenantIsolationCondition("id")});
      -- D20: superadmin lee y escribe Tenant.
      CREATE POLICY superadmin_all ON "Tenant" FOR ALL
        USING (${ROLE_EXPR} = 'superadmin')
        WITH CHECK (${ROLE_EXPR} = 'superadmin');
      -- D20: los jobs 'system' solo listan Tenant (y Subscription cuando exista) para saber donde trabajar.
      CREATE POLICY system_read ON "Tenant" FOR SELECT
        USING (${ROLE_EXPR} = 'system');

      -- Un contexto de tenant solo edita sus datos fiscales; status, claves, dominio, ola, etc. son del
      -- superadmin. Las columnas nuevas de Tenant quedan protegidas por defecto.
      -- Funcion comun (no SECURITY DEFINER): corre con los permisos de quien actualiza.
      CREATE FUNCTION tenant_protect_columns() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        BEGIN
          IF COALESCE(current_setting('app.role', true), '') <> 'superadmin'
             AND (to_jsonb(NEW) - ARRAY[${TENANT_EDITABLE_COLUMNS.map((c) => `'${c}'`).join(", ")}])
                 IS DISTINCT FROM
                 (to_jsonb(OLD) - ARRAY[${TENANT_EDITABLE_COLUMNS.map((c) => `'${c}'`).join(", ")}])
          THEN
            RAISE EXCEPTION 'solo el superadmin puede modificar estas columnas de Tenant'
              USING ERRCODE = 'insufficient_privilege';
          END IF;
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER tenant_protect_columns BEFORE UPDATE ON "Tenant"
        FOR EACH ROW EXECUTE FUNCTION tenant_protect_columns();
    `);

    // D20: lectura de superadmin sobre las tablas de infraestructura que el backoffice necesita.
    for (const table of SUPERADMIN_READ_TABLES) {
      await run(`
        CREATE POLICY superadmin_read ON "${table}" FOR SELECT
          USING (${ROLE_EXPR} = 'superadmin');
      `);
    }

    // Ampliacion de D20: filas sin tenant (eventos globales). `system` y `superadmin` solo pueden INSERTAR;
    // nadie mas las lee ni las modifica (el superadmin las lee por superadmin_read).
    // Ojo: un INSERT ... RETURNING de `system` falla (no puede leer la fila): usar `returning: false`.
    for (const table of NULL_INSERT_TABLES) {
      await run(`
        CREATE POLICY null_insert ON "${table}" FOR INSERT
          WITH CHECK ("tenantId" IS NULL AND ${ROLE_EXPR} IN ('system', 'superadmin'));
      `);
    }

    // Ampliacion de D20: el superadmin accede SOLO a sus propias filas sin tenant, identificadas por
    // app.user_id (fijado por el middleware tras validar el 2FA). Sin INSERT ni DELETE sobre User.
    await run(`
      CREATE POLICY superadmin_self_select ON "User" FOR SELECT USING (${SUPERADMIN_SELF_USER});
      CREATE POLICY superadmin_self_update ON "User" FOR UPDATE
        USING (${SUPERADMIN_SELF_USER}) WITH CHECK (${SUPERADMIN_SELF_USER});
      CREATE POLICY superadmin_self_select ON "RefreshToken" FOR SELECT USING (${SUPERADMIN_SELF_TOKEN});
      CREATE POLICY superadmin_self_insert ON "RefreshToken" FOR INSERT WITH CHECK (${SUPERADMIN_SELF_TOKEN});
      CREATE POLICY superadmin_self_update ON "RefreshToken" FOR UPDATE
        USING (${SUPERADMIN_SELF_TOKEN}) WITH CHECK (${SUPERADMIN_SELF_TOKEN});
    `);
    // `LoginRateLimit` es global (solo hashes): sin RLS, decision documentada en modelo-datos.md.
  },

  async down(run) {
    await run(`
      DROP POLICY IF EXISTS superadmin_self_update ON "RefreshToken";
      DROP POLICY IF EXISTS superadmin_self_insert ON "RefreshToken";
      DROP POLICY IF EXISTS superadmin_self_select ON "RefreshToken";
      DROP POLICY IF EXISTS superadmin_self_update ON "User";
      DROP POLICY IF EXISTS superadmin_self_select ON "User";
    `);
    for (const table of NULL_INSERT_TABLES) {
      await run(`DROP POLICY IF EXISTS null_insert ON "${table}";`);
    }
    for (const table of SUPERADMIN_READ_TABLES) {
      await run(`DROP POLICY IF EXISTS superadmin_read ON "${table}";`);
    }
    await run(`
      DROP TRIGGER IF EXISTS tenant_protect_columns ON "Tenant";
      DROP FUNCTION IF EXISTS tenant_protect_columns();
      DROP POLICY IF EXISTS system_read ON "Tenant";
      DROP POLICY IF EXISTS superadmin_all ON "Tenant";
      DROP POLICY IF EXISTS tenant_isolation_update ON "Tenant";
      DROP POLICY IF EXISTS tenant_isolation_select ON "Tenant";
      ALTER TABLE "Tenant" NO FORCE ROW LEVEL SECURITY;
      ALTER TABLE "Tenant" DISABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS superadmin_audit_insert ON "AuditLog";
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
