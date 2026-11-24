import { readdirSync, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * D45 (senal de seguridad): un tenant solo sale de `provisioning` hacia `active` por una accion del superadmin
 * (`admin-tenant.service`, con la verificacion de activacion) y solo vuelve a `active` desde la mora por un pago
 * registrado (`billing.payments.service`, que consulta antes a Mercado Pago) o por el cron de ciclo de vida
 * (`billing.lifecycle.service`). Ninguna ruta del tenant (panel, sitio) escribe `Tenant.status`.
 *
 * ESTA GUARDA ES ESTATICA Y SOLO ES UNA SENAL: si alguien agrega otro escritor, falla y obliga a revisarlo. El control
 * EFECTIVO esta en la base: el trigger `tenant_protect_columns` (migracion 007, ampliado en la 042) y la politica
 * `system_update` (010), que probamos con SQL real en `billing-overview.int.test.ts`.
 */
const API = fileURLToPath(new URL("../../../", import.meta.url));
const ROOTS = ["src", "scripts"];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "migrations" || entry.name === "node_modules") continue;
      out.push(...sourceFiles(full));
    } else if (entry.name.endsWith(".ts") && !/\.(test|spec)\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const files = ROOTS.map((root) => join(API, root))
  .filter((dir) => existsSync(dir))
  .flatMap(sourceFiles)
  .map((full) => ({
    path: relative(API, full).split(sep).join("/"),
    text: readFileSync(full, "utf8"),
  }));
const where = (test: (text: string) => boolean): string[] =>
  files.filter((file) => test(file.text)).map((file) => file.path);

const REPOSITORY = "src/db/repositories/tenant-status.repository.ts";
const SEED_SITE = "src/db/seeds/seed-site.ts";
const ADMIN = "src/modules/admin/admin-tenant.service.ts";

describe("quien escribe Tenant.status (D45, senal estatica)", () => {
  it("el scaneo ve las carpetas esperadas (src y scripts)", () => {
    expect(files.some((file) => file.path.startsWith("src/modules/billing/"))).toBe(true);
    expect(files.some((file) => file.path.startsWith("scripts/"))).toBe(true);
  });

  it("todo UPDATE de Tenant que toque `status` (en cualquier posicion del SET) vive en un unico repositorio", () => {
    const touchesStatus = /UPDATE\s+"?Tenant"?\s+SET\b[^;`]*?"?\bstatus\b"?\s*=/is;
    expect(where((text) => touchesStatus.test(text))).toEqual([REPOSITORY]);
  });

  it("el SQL crudo que escribe Tenant (UPDATE, INSERT, DELETE) esta en una lista cerrada", () => {
    const writesTenant =
      /\b(UPDATE\s+"?Tenant"?\s|INSERT\s+INTO\s+"?Tenant"?[\s(]|DELETE\s+FROM\s+"?Tenant"?\b)/i;
    expect(where((text) => writesTenant.test(text)).sort()).toEqual([REPOSITORY, SEED_SITE]);
  });

  it("`sequelize.literal` que menciona Tenant y los metodos masivos o de upsert del modelo no se usan", () => {
    expect(where((text) => /literal\([^)]*"?\bTenant\b"?/i.test(text))).toEqual([]);
    expect(
      where((text) =>
        /TenantModel\.(increment|decrement|findOrCreate|findCreateFind|upsert|bulkCreate|update|destroy)\b/.test(
          text,
        ),
      ),
    ).toEqual([]);
  });

  it("el repositorio solo lo crean el pago/webhook y el ciclo de vida, y nadie lo reexporta", () => {
    const users = where(
      (text) =>
        /from\s+["'][^"']*tenant-status\.repository/.test(text) ||
        /createTenantStatusRepository\(/.test(text),
    ).sort();
    expect(users).toEqual([
      REPOSITORY,
      "src/modules/billing/billing.lifecycle.service.ts",
      "src/modules/billing/billing.payments.service.ts",
    ]);
    const reexports =
      /export\s+(\*|\{[^}]*\}|type\s+\{[^}]*\})\s+from\s+["'][^"']*tenant-status\.repository/i;
    expect(where((text) => reexports.test(text))).toEqual([]);
    expect(where((text) => /export\s+\*\s+from\s+["']\.\/tenant-status/i.test(text))).toEqual([]);
  });

  it("el modelo Tenant solo se crea y se guarda desde el backoffice del superadmin", () => {
    const writers = where((text) =>
      /TenantModel\.create\(|\btenant\.(save|update|set)\(|\btenant\.status\s*=(?!=)/.test(text),
    );
    expect(writers).toEqual([ADMIN]);
  });

  it("la activacion provisioning -> active (`checkTenantActivation`) solo existe en el backoffice", () => {
    expect(where((text) => text.includes("checkTenantActivation"))).toEqual([ADMIN]);
  });

  it("el pago y el ciclo de vida reactivan solo desde la mora (`checkReactivation`), nunca desde provisioning", () => {
    const payments = files.find(
      (file) => file.path === "src/modules/billing/billing.payments.service.ts",
    );
    expect(payments?.text).toContain("checkReactivation");
    expect(payments?.text).not.toContain("checkTenantActivation");
  });
});
