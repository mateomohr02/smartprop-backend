import { validatePublishable, type PublishError } from "@smartprop/shared";
import type { ListingModel } from "../../db/models/listing.model.js";
import { ListingTranslationModel } from "../../db/models/listing-translation.model.js";
import { PropertyMediaModel } from "../../db/models/property-media.model.js";
import { PropertyModel } from "../../db/models/property.model.js";
import { CodedError, notFound } from "../../shared/http/errors.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import type { TenantInfo } from "./listing.loaders.js";

/** 422 `PUBLISH_VALIDATION_FAILED` con la lista por campo de `validatePublishable`. */
export function publishValidationError(errors: PublishError[]): CodedError {
  return new CodedError(
    "La publicación está incompleta: complete los datos obligatorios para publicarla",
    422,
    "PUBLISH_VALIDATION_FAILED",
    errors,
  );
}

/**
 * Errores de `validatePublishable` con los datos que hay AHORA en la transaccion (inmueble, medios,
 * traducciones y matricula). Quien llama debe tener el inmueble bloqueado (`FOR NO KEY UPDATE`, siempre DESPUES
 * del bloqueo de la publicacion: orden listing -> property) para que ni una foto borrada ni una localidad
 * quitada en otra transaccion cambien el resultado entre la validacion y el commit (TOCTOU).
 */
export async function collectPublishErrors(
  listing: ListingModel,
  tenant: TenantInfo,
): Promise<PublishError[]> {
  const tenantId = requireTenantId();
  const property = await PropertyModel.findOne({ where: { id: listing.propertyId, tenantId } });
  if (!property) throw notFound();
  const [media, translations] = await Promise.all([
    PropertyMediaModel.findAll({ where: { tenantId, propertyId: property.id } }),
    ListingTranslationModel.findAll({ where: { tenantId, listingId: listing.id } }),
  ]);
  return validatePublishable(
    {
      priceAmount: listing.priceAmount,
      translations: translations.map((t) => ({
        locale: t.locale,
        title: t.title,
        description: t.description,
        status: t.status,
      })),
    },
    {
      propertyTypeId: property.propertyTypeId,
      localityId: property.localityId,
      address: property.address,
    },
    media.map((m) => ({ type: m.type, position: m.position, altByLocale: m.altByLocale })),
    { brokerLicense: tenant.brokerLicense },
  );
}

export async function assertPublishable(listing: ListingModel, tenant: TenantInfo): Promise<void> {
  const errors = await collectPublishErrors(listing, tenant);
  if (errors.length > 0) throw publishValidationError(errors);
}
