import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { EnvError, loadMigratorEnv } from "../../config/env.js";
import { createSequelize } from "../sequelize.js";
import { SeedSiteError, assertSeedAllowed, seedTenantSite } from "./seed-site.js";

/**
 * CLI de la config del sitio de un tenant (M4-02, desarrollo). Uso:
 *   pnpm --filter @smartprop/api run db:seed:site -- --tenant <slug> [--domain <host>] [--config <archivo.json>]
 * Con NODE_ENV=production se niega salvo `--allow-production` (es para desarrollo y pruebas).
 * Usa MIGRATOR_DATABASE_URL (rol `migrator`), nunca la URL de la aplicacion. Idempotente.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      tenant: { type: "string" },
      domain: { type: "string" },
      config: { type: "string" },
      "allow-production": { type: "boolean", default: false },
    },
  });
  assertSeedAllowed({
    nodeEnv: process.env.NODE_ENV,
    allowProduction: values["allow-production"] === true,
  });
  if (!values.tenant) throw new SeedSiteError("Falta --tenant <slug>");
  const config: unknown = values.config
    ? JSON.parse(readFileSync(values.config, "utf8"))
    : undefined;
  const env = loadMigratorEnv();
  const sequelize = createSequelize(env.MIGRATOR_DATABASE_URL, { poolMax: 2 });
  try {
    const result = await seedTenantSite(sequelize, {
      tenantSlug: values.tenant,
      ...(config === undefined ? {} : { config }),
      ...(values.domain ? { domain: values.domain } : {}),
    });
    console.warn(JSON.stringify(result));
  } finally {
    await sequelize.close();
  }
}

main().catch((error: unknown) => {
  if (error instanceof EnvError || error instanceof SeedSiteError) {
    console.error(error.message);
  } else {
    console.error("Fallo el seed del sitio:", error instanceof Error ? error.message : error);
  }
  process.exit(1);
});
