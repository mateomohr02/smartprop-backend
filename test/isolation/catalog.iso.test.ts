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
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
       AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenantId' AND NOT a.attisdropped)`,
  );

const publicTables = () =>
  names(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND c.relname <> 'SequelizeMeta'`,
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

  it("las tablas 'global' no tienen tenantId ni RLS, y 'tenant-identity' es solo Tenant", async () => {
    for (const table of registered("global")) {
      expect(await tablesWithTenantId()).not.toContain(table);
      const [row] = (
        await world.migrator.query<{ relrowsecurity: boolean }>(
          `SELECT relrowsecurity FROM pg_class WHERE relname = $1 AND relkind = 'r'`,
          [table],
        )
      ).rows;
      expect(row?.relrowsecurity, `${table} es global: no lleva RLS`).toBe(false);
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
        entry.superadminRead ||
        entry.nullInsert ||
        entry.superadminAuditInsert ||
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
