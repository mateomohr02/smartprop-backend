import { EnvError, loadMigratorEnv } from "../../config/env.js";
import { createSequelize } from "../sequelize.js";
import { parseArgs } from "node:util";
import { SeedPlansError, assertSeedPlansAllowed, seedPlans } from "./seed-plans.js";

/**
 * CLI del catalogo de planes (M8-02, D24). Uso: `pnpm --filter @smartprop/api run db:seed:plans`.
 * Idempotente. Los planes nuevos nacen con precios de PRUEBA claramente falsos: el alumno carga los reales en `Plan`
 * antes de activar clientes; volver a correr el seed no los pisa. Usa MIGRATOR_DATABASE_URL (rol `migrator`).
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { "allow-production": { type: "boolean", default: false } },
  });
  assertSeedPlansAllowed({
    nodeEnv: process.env.NODE_ENV,
    allowProduction: values["allow-production"] === true,
  });
  const env = loadMigratorEnv();
  const sequelize = createSequelize(env.MIGRATOR_DATABASE_URL, { poolMax: 2 });
  try {
    const result = await seedPlans(sequelize);
    console.warn(JSON.stringify(result));
    if (result.created.length > 0) {
      console.warn(
        "ATENCION: los planes creados tienen precios de PRUEBA (no comerciales). Cargue los precios reales en la tabla Plan antes de activar clientes.",
      );
    }
  } finally {
    await sequelize.close();
  }
}

main().catch((error: unknown) => {
  if (error instanceof EnvError || error instanceof SeedPlansError) console.error(error.message);
  else console.error("Fallo el seed de planes:", error instanceof Error ? error.message : error);
  process.exit(1);
});
