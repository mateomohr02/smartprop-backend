import {
  PREVIEW_CLOCK_SKEW_SECONDS,
  PublicSitePreviewDtoSchema,
  type ExchangeSitePreviewDto,
  TenantSiteSchema,
  checkPreviewClaims,
  toPublicSiteDto,
} from "@smartprop/shared";
import { Op, UniqueConstraintError } from "sequelize";
import { SitePreviewUseModel } from "../../db/models/site-preview-use.model.js";
import { TenantSiteModel } from "../../db/models/tenant-site.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { Clock } from "../../shared/clock/index.js";
import { notFound, unauthorized } from "../../shared/http/errors.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import type { SiteFeatureSource } from "../public-site/public-site.config.js";
import type { PreviewSessions } from "./site-preview.sessions.js";
import { verifyPreviewToken } from "./site-preview.token.js";

export interface SitePreviewExchangeDeps {
  previewKey: Buffer;
  features: SiteFeatureSource;
  clock: Clock;
  /** Sesiones guardadas por la API: el canje crea una y devuelve su id. */
  sessions: PreviewSessions;
}

/**
 * Canje de la vista previa (L07 paso 6-7): el SITIO (con su firma HMAC, que fija el tenant) cambia el token por el
 * borrador listo para renderizar. Corre en la transaccion de TENANT de la cadena publica: el tenant es el de la firma,
 * nunca el del token ni el del body. Todo fallo (firma, forma, otro tenant, vencido, ya usado) es 401 con el mismo
 * mensaje: el sitio no aprende POR QUE. Una respuesta de error hace rollback, asi un intento fallido no consume el
 * `jti`; el canje exitoso lo guarda en `SitePreviewUse` y un segundo canje del mismo token ya no pasa (un solo uso).
 * Respuesta igual de filtrada que el sitio publico (secciones visibles, idiomas del plan): no revela nada que el
 * publico no vea salvo el borrador mismo. No toca las metricas.
 */
export function createSitePreviewExchange({
  previewKey,
  features,
  clock,
  sessions,
}: SitePreviewExchangeDeps) {
  return {
    async exchange(token: string): Promise<ExchangeSitePreviewDto> {
      const tenantId = requireTenantId();
      const claims = verifyPreviewToken(previewKey, token);
      if (!claims) throw unauthorized();
      const now = clock.now();
      const checked = checkPreviewClaims(claims, {
        tenantId,
        nowSeconds: Math.floor(now.getTime() / 1000),
      });
      if (!checked.ok) throw unauthorized();

      // Higiene: los `jti` vencidos de este tenant ya no pueden volver a canjearse (el token vencio).
      await SitePreviewUseModel.destroy({ where: { tenantId, expiresAt: { [Op.lt]: now } } });
      try {
        await SitePreviewUseModel.create({
          tenantId,
          jti: claims.jti,
          expiresAt: new Date((claims.exp + PREVIEW_CLOCK_SKEW_SECONDS) * 1000),
        });
      } catch (error) {
        if (error instanceof UniqueConstraintError) throw unauthorized();
        throw error;
      }

      const tenant = await TenantModel.findOne({
        where: { id: tenantId },
        attributes: ["id", "domain", "siteUrl", "legalName", "brokerLicense"],
      });
      const site = await TenantSiteModel.findOne({
        where: { tenantId },
        attributes: ["tenantId", "draftConfig", "publishedConfig", "publishedVersion"],
      });
      const raw = site?.draftConfig ?? site?.publishedConfig ?? null;
      if (!tenant || !site || raw === null) throw notFound();
      const config = TenantSiteSchema.safeParse(raw);
      if (!config.success)
        throw new Error("La configuracion guardada del sitio no cumple el contrato");
      const host = tenant.domain ?? hostOf(tenant.siteUrl);
      if (host === null) throw notFound();
      const draft = PublicSitePreviewDtoSchema.parse({
        ...toPublicSiteDto(config.data, {
          // La version que tendria al publicarse.
          version: site.publishedVersion + 1,
          canonicalHost: host,
          features: await features.enabledFeatures(tenantId),
          legalName: tenant.legalName,
          brokerLicense: tenant.brokerLicense,
        }),
        preview: true,
      });
      // La sesion la guarda la API (en Vercel hay varias instancias del sitio): el sitio la consulta con su id.
      const session = await sessions.create(draft);
      return {
        ...draft,
        sessionId: session.sessionId,
        sessionExpiresAt: session.expiresAt.toISOString(),
      };
    },
  };
}

function hostOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}
