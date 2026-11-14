import { isDeepStrictEqual } from "node:util";
import { SITE_HOST_REGEX, TenantSiteSchema, type TenantSite } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { defaultSiteConfig } from "./data/default-site-config.js";

/**
 * Carga la configuracion PUBLICADA del sitio de un tenant (M4-02). El editor del superadmin llega en M9: hasta
 * entonces la config se carga con este script (desarrollo y pruebas). Usa la conexion del rol `migrator`
 * (no pasa por RLS, igual que el seed de catalogos): la API nunca escribe `TenantSite`.
 *
 * - Valida con `TenantSiteSchema` antes de tocar la base: una config invalida no se carga.
 * - Idempotente: si la config publicada ya es esa, no cambia nada ni sube la version; si cambia, publica
 *   la version siguiente (borrador = publicada).
 * - `domain` (opcional) fija `Tenant.domain` si el tenant aun no lo tiene (RT-18: el sitio exige dominio
 *   propio). Esa columna solo la cambia el superadmin (trigger `tenant_protect_columns`): se asume ese rol
 *   dentro de la transaccion del script.
 * Las funcionalidades (idiomas, secciones) dependen del plan; ese dato llega en M8 (ver `SiteFeatureSource`).
 */
export interface SeedSiteOptions {
  tenantSlug: string;
  /** Config a publicar; por defecto la de desarrollo (`defaultSiteConfig`). */
  config?: unknown;
  domain?: string;
  now?: Date;
}

export interface SeedSiteResult {
  tenantId: string;
  version: number;
  /** `false` si la config publicada ya era la misma. */
  changed: boolean;
}

export class SeedSiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedSiteError";
  }
}

/**
 * El script es para desarrollo y pruebas: pisa la config publicada de un tenant sin pasar por el editor (ni su
 * auditoria ni sus versiones). Con `NODE_ENV=production` se niega, salvo un flag explicito de quien lo corre.
 */
export function assertSeedAllowed(options: {
  nodeEnv: string | undefined;
  allowProduction: boolean;
}): void {
  if (options.nodeEnv === "production" && !options.allowProduction) {
    throw new SeedSiteError(
      "db:seed:site no corre con NODE_ENV=production (pisa la config publicada sin pasar por el editor); si de verdad hace falta, agregue --allow-production",
    );
  }
}

export async function seedTenantSite(
  sequelize: Sequelize,
  options: SeedSiteOptions,
): Promise<SeedSiteResult> {
  const parsed = TenantSiteSchema.safeParse(options.config ?? defaultSiteConfig());
  if (!parsed.success) {
    throw new SeedSiteError(
      `La configuracion del sitio no es valida: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  const config: TenantSite = parsed.data;
  if (options.domain !== undefined && !SITE_HOST_REGEX.test(options.domain)) {
    throw new SeedSiteError("El dominio no es valido (ej. inmobiliariamohr.com.ar)");
  }
  const now = options.now ?? new Date();

  return sequelize.transaction(async (transaction) => {
    const run = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
      sequelize.query<T>(sql, { bind, type: QueryTypes.SELECT, transaction });

    const tenants = await run<{ id: string; domain: string | null }>(
      `SELECT "id", "domain" FROM "Tenant" WHERE "slug" = $1`,
      [options.tenantSlug],
    );
    const tenant = tenants[0];
    if (!tenant) throw new SeedSiteError(`No existe un tenant con slug "${options.tenantSlug}"`);

    if (options.domain !== undefined && tenant.domain !== options.domain) {
      await run(`SELECT set_config('app.role', 'superadmin', true)`, []);
      await sequelize.query(`UPDATE "Tenant" SET "domain" = $2 WHERE "id" = $1`, {
        bind: [tenant.id, options.domain],
        transaction,
      });
    }

    const current = await run<{ publishedConfig: unknown; publishedVersion: number }>(
      `SELECT "publishedConfig", "publishedVersion" FROM "TenantSite" WHERE "tenantId" = $1`,
      [tenant.id],
    );
    const row = current[0];
    // jsonb no conserva el orden de las claves: se compara el contenido, no el texto.
    if (row && isDeepStrictEqual(row.publishedConfig, JSON.parse(JSON.stringify(config)))) {
      return { tenantId: tenant.id, version: row.publishedVersion, changed: false };
    }
    const version = (row?.publishedVersion ?? 0) + 1;
    await run(
      `INSERT INTO "TenantSite" ("tenantId", "draftConfig", "publishedConfig", "publishedVersion", "publishedAt")
       VALUES ($1, $2::jsonb, $2::jsonb, $3, $4)
       ON CONFLICT ("tenantId") DO UPDATE SET "draftConfig" = EXCLUDED."draftConfig",
         "publishedConfig" = EXCLUDED."publishedConfig", "publishedVersion" = EXCLUDED."publishedVersion",
         "publishedAt" = EXCLUDED."publishedAt", "updatedAt" = now()`,
      [tenant.id, JSON.stringify(config), version, now],
    );
    return { tenantId: tenant.id, version, changed: true };
  });
}
