import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * D45 (invariante de seguridad): un tenant solo sale de `provisioning` hacia `active` por una accion del superadmin
 * (`admin-tenant.service`, con la verificacion de activacion) y solo vuelve a `active` desde la mora por un pago
 * registrado (`billing.payments.service`, que consulta antes a Mercado Pago) o por el cron de ciclo de vida
 * (`billing.lifecycle.service`). Ninguna ruta del tenant (panel, sitio) escribe `Tenant.status`, asi que una bonificada no
 * puede aparecer por un camino de la API del tenant sin pago confirmado. Es una guarda ESTATICA: si alguien agrega otro
 * lugar que escriba el estado, esta prueba falla y obliga a revisarlo (y a actualizar la lista, con auditoria de pagos).
 */
const SRC = fileURLToPath(new URL("../../", import.meta.url));

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "migrations" || entry.name === "seeds") continue;
      out.push(...sourceFiles(full));
    } else if (entry.name.endsWith(".ts") && !/\.(test|spec)\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const files = sourceFiles(SRC).map((full) => ({
  path: relative(SRC, full).split(sep).join("/"),
  text: readFileSync(full, "utf8"),
}));
const where = (test: (text: string) => boolean): string[] =>
  files.filter((file) => test(file.text)).map((file) => file.path);

describe("quien escribe Tenant.status (D45, invariante)", () => {
  it("el UPDATE crudo de Tenant.status vive en un unico repositorio", () => {
    expect(where((text) => /UPDATE\s+"Tenant"\s+SET\s+"status"/.test(text))).toEqual([
      "db/repositories/tenant-status.repository.ts",
    ]);
  });

  it("solo el pago/webhook y el ciclo de vida usan ese repositorio (jobs del sistema, no rutas del tenant)", () => {
    expect(where((text) => text.includes("tenant-status.repository")).sort()).toEqual([
      "modules/billing/billing.lifecycle.service.ts",
      "modules/billing/billing.payments.service.ts",
    ]);
  });

  it("el modelo Tenant solo se crea y se guarda desde el backoffice del superadmin", () => {
    const writers = where((text) =>
      /TenantModel\.(create|update|bulkCreate|upsert|destroy)\(|\btenant\.(save|update)\(/.test(
        text,
      ),
    );
    expect(writers).toEqual(["modules/admin/admin-tenant.service.ts"]);
  });

  it("la activacion provisioning -> active (`checkTenantActivation`) solo existe en el backoffice", () => {
    expect(where((text) => text.includes("checkTenantActivation"))).toEqual([
      "modules/admin/admin-tenant.service.ts",
    ]);
  });

  it("el pago y el ciclo de vida no activan un tenant en provisioning: reactivan solo desde la mora", () => {
    const payments = files.find(
      (file) => file.path === "modules/billing/billing.payments.service.ts",
    );
    expect(payments?.text).toContain("checkReactivation");
    expect(payments?.text).not.toContain("onboarding_completed");
    expect(payments?.text).not.toMatch(/provisioning/);
  });
});
