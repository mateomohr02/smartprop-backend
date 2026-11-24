import { afterAll, describe, expect, it } from "vitest";
import { MODEL_REGISTRY, type ModelRegistration } from "../../src/db/tenant-models.js";
import { inContext } from "../../test-utils/db-context.js";
import { startIsolationWorld } from "../../test-utils/isolation-world.js";

/**
 * CATALOGO (SEC-10, SEC-11, SEC-13, SEC-15), GENERADO desde `pg_class`/`pg_policies`/`pg_proc` y desde
 * `MODEL_REGISTRY`. Si alguien agrega una tabla de tenant sin RLS, sin modelo registrado, con una politica
 * de superadmin/system fuera de D20, o una funcion SECURITY DEFINER nueva, esta suite falla.
 */
const world = await startIsolationWorld();
const REGISTRY = MODEL_REGISTRY as Record<string, ModelRegistration>;
const PII_TABLES = ["Contact", "Lead", "LeadActivity", "Visit", "Consent"];
/**
 * Tablas GLOBALES con RLS (D9 y su ampliacion del 2026-11-12): las unicas tablas sin `tenantId` que
 * guardan datos de negocio. Cada una lleva el MOTIVO de por que es global.
 */
const GLOBAL_TABLES: Record<string, string> = {
  Country: "ubicaciones oficiales compartidas (seed Georef/IBGE); solo lectura para tenants",
  Province: "ubicaciones oficiales compartidas (seed Georef/IBGE); solo lectura para tenants",
  Department: "ubicaciones oficiales compartidas (seed Georef/IBGE); solo lectura para tenants",
  Locality: "ubicaciones oficiales compartidas (seed Georef/IBGE); solo lectura para tenants",
  Neighborhood:
    "barrios compartidos; los pendientes solo los ven su creador y el superadmin (D9, 2026-11-12)",
  PropertyType: "catalogo global (filtros coherentes); lo administra el superadmin",
  Amenity: "catalogo global (filtros coherentes); lo administra el superadmin",
  RoomType: "catalogo global (filtros coherentes); lo administra el superadmin",
  CommercialInquiry:
    "consultas comerciales dirigidas a SmartProp desde smartbusiness.ar (M10-02): NO son datos de ningun tenant (sin tenantId) y llevan datos personales (anonimizados a los 90 dias); RLS por ROL (050): solo `system` inserta, lee y anonimiza y solo el superadmin gestiona; un tenant lee 0 filas",
};
const READ_ALL_TABLES = Object.keys(GLOBAL_TABLES).filter(
  (table) => table !== "Neighborhood" && table !== "CommercialInquiry",
);
/**
 * Tablas globales SIN RLS: excepcion explicita y justificada del catalogo de aislamiento. Una tabla global nueva sin
 * RLS obliga a decidir (y justificar) aca; si lleva datos de un tenant, no es una excepcion valida.
 */
const GLOBAL_WITHOUT_RLS: Record<string, string> = {
  LoginRateLimit: "solo hashes de claves de rate limit; sin tenantId ni datos personales",
  DailySalt:
    "sal aleatoria diaria del hash del visitante (D3, M6-02): sin tenantId ni datos personales, la misma para todos los tenants del dia (el hash ya incluye el tenantId); ningun endpoint la expone y se borra pasadas 48 h",
  Plan: "catalogo comercial de planes (D5, D14, M8-02): slug, features y precio de lista, sin tenantId ni datos personales; es el mismo para todos los tenants y el rol app solo tiene SELECT (lo carga el seed con el rol migrator)",
  PlanPrice:
    "precio de cada plan por ciclo de contratacion (D43.4, migracion 054): catalogo comercial sin tenantId ni datos personales, el mismo para todos los tenants; el rol app solo tiene SELECT (lo carga el seed con el rol migrator)",
};

const FIVE_LOOKUPS = [
  "auth_lookup_invitation",
  "auth_lookup_password_reset",
  "auth_lookup_refresh_token",
  "auth_lookup_user_by_email",
  "site_lookup_key",
];

afterAll(async () => {
  await world.stop();
});

async function names(sql: string, params: unknown[] = []): Promise<string[]> {
  const { rows } = await world.migrator.query<{ name: string }>(sql, params);
  return rows.map((row) => row.name).sort();
}

const tablesWithTenantId = () =>
  names(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition
       AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenantId' AND NOT a.attisdropped)`,
  );

const publicTables = () =>
  names(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition AND c.relname <> 'SequelizeMeta'`,
  );

const registered = (scope: string) =>
  Object.entries(REGISTRY)
    .filter(([, entry]) => entry.scope === scope)
    .map(([table]) => table)
    .sort();

describe("catalogo · modelos registrados vs tablas reales", () => {
  it("las tablas con columna tenantId son exactamente los modelos 'tenant-column' de tenant-models.ts", async () => {
    const real = await tablesWithTenantId();
    const declared = registered("tenant-column");
    expect(
      real.filter((table) => !declared.includes(table)),
      "tabla con tenantId SIN modelo registrado en src/db/tenant-models.ts",
    ).toEqual([]);
    expect(
      declared.filter((table) => !real.includes(table)),
      "modelo registrado como 'tenant-column' que no tiene columna tenantId",
    ).toEqual([]);
  });

  it("toda tabla de la base esta registrada (tenant-column, tenant-identity o global)", async () => {
    const real = await publicTables();
    expect(real.filter((table) => !(table in REGISTRY))).toEqual([]);
    expect(Object.keys(REGISTRY).filter((table) => !real.includes(table))).toEqual([]);
  });

  it("las tablas 'global' no tienen tenantId; solo los catalogos de D9 (GLOBAL_TABLES) llevan RLS, y 'tenant-identity' es solo Tenant", async () => {
    // La lista de globales con RLS es EXPLICITA: una tabla global nueva obliga a decidir aca y en el registro.
    expect(
      registered("global")
        .filter((table) => REGISTRY[table]?.globalRls)
        .sort(),
    ).toEqual(Object.keys(GLOBAL_TABLES).sort());
    // Las globales sin RLS son EXACTAMENTE las justificadas (con su motivo).
    expect(
      registered("global")
        .filter((table) => !REGISTRY[table]?.globalRls)
        .sort(),
    ).toEqual(Object.keys(GLOBAL_WITHOUT_RLS).sort());
    for (const reason of Object.values(GLOBAL_WITHOUT_RLS))
      expect(reason.length).toBeGreaterThan(20);
    for (const table of registered("global")) {
      expect(await tablesWithTenantId()).not.toContain(table);
      const [row] = (
        await world.migrator.query<{ relrowsecurity: boolean }>(
          `SELECT relrowsecurity FROM pg_class WHERE relname = $1 AND relkind = 'r'`,
          [table],
        )
      ).rows;
      const expectsRls = table in GLOBAL_TABLES;
      expect(
        row?.relrowsecurity,
        expectsRls
          ? `${table} es un catalogo global: lleva RLS (${GLOBAL_TABLES[table]})`
          : `${table} es global sin catalogo: no lleva RLS`,
      ).toBe(expectsRls);
    }
    expect(registered("tenant-identity")).toEqual(["Tenant"]);
  });

  it("los modelos de Sequelize inicializados son exactamente los registrados", () => {
    const tables = Object.values(world.sequelize.models)
      .map((model) => model.getTableName() as string)
      .sort();
    expect(tables).toEqual(Object.keys(REGISTRY).sort());
  });
});

describe("catalogo · RLS habilitado, forzado y con politica tenant_isolation", () => {
  it("toda tabla con tenantId (y Tenant) tiene RLS + FORCE y la politica tenant_isolation que excluye a superadmin y system", async () => {
    const tables = [...(await tablesWithTenantId()), "Tenant"].sort();
    const problems: string[] = [];
    for (const table of tables) {
      const { rows } = await world.migrator.query<{ rls: boolean; force: boolean }>(
        `SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
         WHERE relname = $1 AND relkind IN ('r','p')`,
        [table],
      );
      if (!rows[0]?.rls) problems.push(`${table}: RLS NO habilitado`);
      if (!rows[0]?.force) problems.push(`${table}: falta FORCE ROW LEVEL SECURITY`);
      // Politicas de aislamiento: `tenant_isolation` (todos los comandos) o una por comando
      // (`tenant_isolation_select/insert/update`, p. ej. AuditLog y Tenant). Todas deben excluir a
      // superadmin/system (solo vale el contexto plano) y fallar cerrado (NULLIF).
      const { rows: policies } = await world.migrator.query<{
        policyname: string;
        qual: string | null;
        with_check: string | null;
      }>(
        `SELECT policyname, qual, with_check FROM pg_policies
         WHERE schemaname = 'public' AND tablename = $1 AND policyname LIKE 'tenant_isolation%'`,
        [table],
      );
      if (policies.length === 0) {
        problems.push(`${table}: falta la politica 'tenant_isolation'`);
        continue;
      }
      for (const policy of policies) {
        for (const [part, expr] of [
          ["USING", policy.qual],
          ["WITH CHECK", policy.with_check],
        ] as const) {
          if (!expr) continue;
          if (!expr.includes("app.role"))
            problems.push(
              `${table}.${policy.policyname} (${part}) no excluye el rol de superadmin/system`,
            );
          if (!expr.includes("NULLIF"))
            problems.push(
              `${table}.${policy.policyname} (${part}) no falla cerrado (falta NULLIF)`,
            );
        }
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("catalogo · tablas globales de D9: RLS forzado y politicas exactas", () => {
  const policiesOf = async (table: string) => {
    const { rows } = await world.migrator.query<{
      policyname: string;
      cmd: string;
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT policyname, cmd, qual, with_check FROM pg_policies
       WHERE schemaname = 'public' AND tablename = $1 ORDER BY policyname`,
      [table],
    );
    return rows;
  };

  it("toda tabla de GLOBAL_TABLES tiene RLS habilitado y FORCE", async () => {
    for (const table of Object.keys(GLOBAL_TABLES)) {
      const { rows } = await world.migrator.query<{ rls: boolean; force: boolean }>(
        `SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
         WHERE relname = $1 AND relkind = 'r'`,
        [table],
      );
      expect(rows[0], table).toEqual({ rls: true, force: true });
    }
  });

  it("ubicaciones y catalogos: exactamente `read_all` (SELECT, true) y `superadmin_write` (ALL, solo superadmin)", async () => {
    for (const table of READ_ALL_TABLES) {
      const policies = await policiesOf(table);
      expect(
        policies.map((p) => [p.policyname, p.cmd]),
        table,
      ).toEqual([
        ["read_all", "SELECT"],
        ["superadmin_write", "ALL"],
      ]);
      const [readAll, write] = policies;
      expect(readAll?.qual, `${table}.read_all`).toBe("true");
      for (const expr of [write?.qual, write?.with_check]) {
        expect(expr, `${table}.superadmin_write`).toContain("app.role");
        expect(expr, `${table}.superadmin_write`).toContain("'superadmin'");
      }
    }
  });

  it("Neighborhood: exactamente aprobados, pendientes del creador, insercion pendiente del tenant y superadmin", async () => {
    const policies = await policiesOf("Neighborhood");
    expect(policies.map((p) => [p.policyname, p.cmd])).toEqual([
      ["approved_read", "SELECT"],
      ["creator_insert_pending", "INSERT"],
      ["creator_read_pending", "SELECT"],
      ["superadmin_all", "ALL"],
    ]);
    const byName = Object.fromEntries(policies.map((p) => [p.policyname, p]));
    expect(byName.approved_read?.qual).toContain("approved");
    expect(byName.approved_read?.qual).not.toContain("app.");
    // Pendientes: solo el creador, en contexto de tenant plano (excluye superadmin/system) y fallando cerrado.
    for (const expr of [
      byName.creator_read_pending?.qual,
      byName.creator_insert_pending?.with_check,
    ]) {
      expect(expr).toContain("createdByTenantId");
      expect(expr).toContain("pending_review");
      expect(expr).toContain("app.tenant_id");
      expect(expr).toContain("app.role");
      expect(expr).toContain("NULLIF");
    }
    // El tenant no puede insertar aprobados ni alias.
    expect(byName.creator_insert_pending?.with_check).toContain("aliasOfId");
    // El tenant no tiene politica de UPDATE ni DELETE.
    expect(policies.filter((p) => ["UPDATE", "DELETE"].includes(p.cmd))).toEqual([]);
    expect(byName.superadmin_all?.qual).toContain("'superadmin'");
  });

  it("el rol app no tiene TRUNCATE, DROP ni REFERENCES sobre los catalogos; readonly no tiene acceso", async () => {
    for (const table of Object.keys(GLOBAL_TABLES)) {
      const { rows } = await world.migrator.query<{ priv: string; who: string; has: boolean }>(
        `SELECT p AS priv, r AS who, has_table_privilege(r, $1::regclass, p) AS has
         FROM unnest(ARRAY['TRUNCATE','REFERENCES','TRIGGER']) AS p, unnest(ARRAY['app']) AS r
         UNION ALL
         SELECT 'SELECT', 'readonly', has_table_privilege('readonly', $1::regclass, 'SELECT')`,
        [`"${table}"`],
      );
      expect(
        rows.filter((row) => row.has),
        table,
      ).toEqual([]);
    }
  });
});

describe("catalogo · funciones SECURITY DEFINER (SEC-13)", () => {
  it("son exactamente las cinco de D20 ampliada y ninguna es ejecutable por PUBLIC", async () => {
    expect(
      await names(
        `SELECT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog','information_schema')`,
      ),
    ).toEqual(FIVE_LOOKUPS);
    expect(
      await names(
        `SELECT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname = 'public' AND has_function_privilege('public', p.oid, 'EXECUTE')`,
      ),
    ).toEqual([]);
  });
});

describe("catalogo · politicas de superadmin y system (D20)", () => {
  it("solo existen en tablas que D20 permite, y nunca en datos personales", async () => {
    const { rows } = await world.migrator.query<{ tablename: string }>(
      `SELECT DISTINCT tablename FROM pg_policies
       WHERE schemaname = 'public'
         AND (coalesce(qual,'') ~* 'superadmin|system' OR coalesce(with_check,'') ~* 'superadmin|system')`,
    );
    const withPolicy = rows.map((row) => row.tablename).sort();
    const allowed = new Set<string>(["Tenant"]);
    for (const [table, entry] of Object.entries(REGISTRY)) {
      if (
        entry.globalRls ||
        entry.superadminRead ||
        entry.nullInsert ||
        entry.superadminAuditInsert ||
        entry.superadminAuditUpdate ||
        entry.superadminSelf
      ) {
        allowed.add(table);
      }
    }
    expect(withPolicy.filter((table) => !allowed.has(table))).toEqual([]);
    expect(withPolicy.filter((table) => PII_TABLES.includes(table))).toEqual([]);
    // El registro no concede acceso fuera de tenant a tablas de datos personales.
    expect(
      Object.keys(REGISTRY).filter((table) => PII_TABLES.includes(table) && allowed.has(table)),
    ).toEqual([]);
  });
});

describe("catalogo · comportamiento generado por tabla (SEC-10, SEC-11, SEC-12, SEC-15)", () => {
  const tenantTables = Object.entries(REGISTRY)
    .filter(([, entry]) => entry.scope === "tenant-column")
    .map(([table]) => table)
    .sort();

  it("SEC-10 · sin app.tenant_id, cada tabla de tenant devuelve 0 filas aunque tenga datos", async () => {
    await inContext(world.appClient, null, async (client) => {
      for (const table of tenantTables) {
        const { rows } = await client.query(`SELECT 1 FROM "${table}"`);
        expect(rows.length, `${table} devolvio filas sin app.tenant_id`).toBe(0);
      }
    });
  });

  it("SEC-11/SEC-15 · el superadmin (con o sin tenant y auditoria) no ve filas de tenant fuera de las tablas de D20", async () => {
    const readable = tenantTables.filter((table) => REGISTRY[table]?.superadminRead);
    for (const ctx of [
      { role: "superadmin" as const },
      { role: "superadmin" as const, userId: world.seed.superadminId },
      { role: "superadmin" as const, auditTenantId: world.seed.a.id },
      { role: "superadmin" as const, tenantId: world.seed.a.id, userId: world.seed.superadminId },
    ]) {
      await inContext(world.appClient, ctx, async (client) => {
        for (const table of tenantTables.filter((t) => !readable.includes(t))) {
          const { rows } = await client.query<{ tenantId: string | null }>(
            `SELECT "tenantId" FROM "${table}"`,
          );
          // Solo sus propias filas sin tenant (User/RefreshToken con app.user_id); jamas filas de un tenant.
          expect(
            rows.filter((row) => row.tenantId !== null),
            `${table} devolvio filas de tenant al superadmin (${JSON.stringify(ctx)})`,
          ).toEqual([]);
          if (!ctx.userId) expect(rows, `${table} sin app.user_id`).toEqual([]);
        }
      });
    }
  });

  it("SEC-12 · system solo ve Tenant y las filas sin tenant de OutboxJob", async () => {
    await inContext(world.appClient, { role: "system" }, async (client) => {
      for (const table of tenantTables) {
        const { rows } = await client.query<{ tenantId: string | null }>(
          `SELECT "tenantId" FROM "${table}"`,
        );
        expect(
          rows.filter((row) => row.tenantId !== null),
          `${table} devolvio filas de tenant al rol system`,
        ).toEqual([]);
        if (table !== "OutboxJob") expect(rows, `${table} visible para system`).toEqual([]);
      }
    });
  });

  it("SEC-12 · un tenant plano ve solo sus filas en cada tabla (A y B, generado)", async () => {
    for (const [mine, other] of [
      [world.seed.a.id, world.seed.b.id],
      [world.seed.b.id, world.seed.a.id],
    ] as const) {
      await inContext(world.appClient, { tenantId: mine }, async (client) => {
        for (const table of tenantTables) {
          const { rows } = await client.query<{ tenantId: string | null }>(
            `SELECT "tenantId" FROM "${table}"`,
          );
          expect(rows.length, `${table}: el tenant no ve sus propias filas`).toBeGreaterThan(0);
          expect(
            rows.every((row) => row.tenantId === mine),
            `${table} mostro filas de ${other}`,
          ).toBe(true);
        }
      });
    }
  });
});
