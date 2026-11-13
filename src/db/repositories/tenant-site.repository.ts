import { TenantModel } from "../models/tenant.model.js";
import { TenantSiteModel } from "../models/tenant-site.model.js";
import { requireTenantId } from "../../shared/tenancy/index.js";

/** Lo que el sitio publico necesita de `TenantSite` y de `Tenant`: solo la configuracion PUBLICADA. */
export interface PublishedSiteRow {
  /** `publishedConfig` crudo: la capa de servicio lo valida con `TenantSiteSchema`. */
  config: unknown;
  version: number;
  publishedAt: Date;
  /** `Tenant.domain`: nulo mientras el tenant no tiene dominio propio (RT-18). */
  domain: string | null;
  legalName: string | null;
  brokerLicense: string | null;
}

/**
 * Acceso a la configuracion del sitio del tenant del contexto. Corre con los modelos (guard del ORM:
 * `tenantId` explicito, el del contexto) y en la transaccion del contexto; RLS es la segunda barrera.
 * Nunca lee el borrador (`draftConfig`): el sitio publico solo ve lo publicado.
 */
export function createTenantSiteRepository() {
  return {
    /** La config publicada del tenant del contexto, o `null` si nunca se publico (o no hay fila). */
    async findPublished(): Promise<PublishedSiteRow | null> {
      const tenantId = requireTenantId();
      const site = await TenantSiteModel.findOne({
        where: { tenantId },
        attributes: ["tenantId", "publishedConfig", "publishedVersion", "publishedAt"],
      });
      if (!site || site.publishedConfig === null || site.publishedConfig === undefined) {
        return null;
      }
      if (site.publishedAt === null || site.publishedVersion < 1) return null;
      const tenant = await TenantModel.findOne({
        where: { id: tenantId },
        attributes: ["id", "domain", "legalName", "brokerLicense"],
      });
      if (!tenant) return null;
      return {
        config: site.publishedConfig,
        version: site.publishedVersion,
        publishedAt: site.publishedAt,
        domain: tenant.domain,
        legalName: tenant.legalName,
        brokerLicense: tenant.brokerLicense,
      };
    },
  };
}

export type TenantSiteRepository = ReturnType<typeof createTenantSiteRepository>;
