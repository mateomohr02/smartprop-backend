import {
  SiteLocalesSchema,
  appendUtmParams,
  buildUtmParams,
  canonicalOrigin,
  type ListingOperation,
  type Locale,
  type UtmLinkRequest,
  type UtmLinkResponse,
} from "@smartprop/shared";
import { ListingModel } from "../../db/models/listing.model.js";
import { ListingTranslationModel } from "../../db/models/listing-translation.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { TenantSiteModel } from "../../db/models/tenant-site.model.js";
import { CodedError, notFound } from "../../shared/http/errors.js";
import { requireTenantId } from "../../shared/tenancy/index.js";

/**
 * Primer segmento de la URL publica de una publicacion, por idioma y operacion. ESPEJO de `OPERATION_SEGMENT` en
 * `apps/site/src/lib/routes/site-routes.ts` (la tabla de rutas del sitio): si una cambia, la otra tambien. Pedido para
 * contracts: moverla a `packages/shared/src/site` y que el sitio y la API lean la misma (hoy solo `es` esta en shared,
 * como `OPERATION_URL_VALUES`, y una prueba lo cruza).
 */
export const PUBLIC_OPERATION_SEGMENT: Readonly<
  Record<Locale, Readonly<Record<ListingOperation, string>>>
> = {
  es: { sale: "venta", rent: "alquiler", temporary: "temporario" },
  pt: { sale: "venda", rent: "aluguel", temporary: "temporada" },
  en: { sale: "sale", rent: "rent", temporary: "short-term" },
};

/** Ruta publica del detalle en el idioma PRINCIPAL (sin prefijo de idioma): `/<operacion>/<slug>`. */
export function publicListingPath(
  operation: ListingOperation,
  slug: string,
  locale: Locale,
): string {
  return `/${PUBLIC_OPERATION_SEGMENT[locale][operation]}/${slug}`;
}

/**
 * 409 `CONFLICT`: el link no se puede armar todavia (sin dominio, sitio sin publicar, publicacion no publicada). El
 * `message` explica el motivo; codigos propios (`SITE_DOMAIN_MISSING`...) son un pedido para contracts.
 */
const unavailable = (message: string): CodedError => new CodedError(message, 409, "CONFLICT");

/**
 * `POST /utm-links` (P7, UC-10): arma el link con el dominio del tenant, la ruta publica de la publicacion (o la home)
 * y los UTM del lugar de compartir. Solo lectura: sin efectos secundarios ni outbox. Tenant del contexto, nunca del body;
 * una publicacion de otro tenant es 404 (como una inexistente).
 */
export function createUtmLinkService() {
  /** Idioma principal del sitio PUBLICADO (el que no lleva prefijo en la URL), o `null` si no hay sitio publicado valido. */
  async function defaultLocale(tenantId: string): Promise<Locale | null> {
    const site = await TenantSiteModel.findOne({
      where: { tenantId },
      attributes: ["tenantId", "publishedConfig"],
    });
    const config = site?.publishedConfig;
    if (typeof config !== "object" || config === null) return null;
    const locales = SiteLocalesSchema.safeParse((config as { locales?: unknown }).locales);
    return locales.success ? locales.data.default : null;
  }

  return {
    async build(input: UtmLinkRequest): Promise<UtmLinkResponse["data"]> {
      const tenantId = requireTenantId();
      const tenant = await TenantModel.findOne({
        where: { id: tenantId },
        attributes: ["id", "domain"],
      });
      if (!tenant) throw notFound();
      // Sin dominio propio no hay sitio publico que enlazar (RT-18).
      if (!tenant.domain) {
        throw unavailable("El sitio todavía no tiene dominio propio: no se puede armar el link.");
      }
      const origin = canonicalOrigin(tenant.domain);
      let base = `${origin}/`;

      if (input.destination.kind === "listing") {
        const listing = await ListingModel.findOne({
          where: { id: input.destination.listingId, tenantId },
          attributes: ["id", "operation", "status"],
        });
        if (!listing) throw notFound();
        if (listing.status !== "published") {
          throw unavailable("Solo se pueden armar links de publicaciones publicadas.");
        }
        const locale = await defaultLocale(tenantId);
        if (!locale) {
          throw unavailable("El sitio todavía no está publicado.");
        }
        // El idioma principal no pasa por aprobacion (misma regla que la API publica).
        const translation = await ListingTranslationModel.findOne({
          where: { tenantId, listingId: listing.id, locale },
          attributes: ["id", "slug"],
        });
        if (!translation) {
          throw unavailable(
            "La publicación no tiene página pública en el idioma principal del sitio.",
          );
        }
        base = `${origin}${publicListingPath(listing.operation, translation.slug, locale)}`;
      }

      return { url: appendUtmParams(base, buildUtmParams(input.placement, input.campaign)) };
    },
  };
}

export type UtmLinkService = ReturnType<typeof createUtmLinkService>;
