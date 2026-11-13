import { CodedError, validationError } from "../../shared/http/errors.js";
import { databaseErrorInfo } from "../../shared/errorlog/db-error.js";

export const conflict = (message: string): CodedError => new CodedError(message, 409, "CONFLICT");

/**
 * Traduce los errores de la base que el servicio no pudo prevenir (carreras entre requests) a la respuesta
 * correcta, para que nunca lleguen al cliente como 500. Solo mira SQLSTATE y nombre de constraint: nunca el
 * mensaje original (puede repetir el valor rechazado). Lo demas se relanza tal cual.
 */
export function translateDbError(error: unknown): never {
  const info = databaseErrorInfo(error);
  if (info) {
    switch (info.constraint) {
      case "Listing_open_property_operation_key":
        throw conflict("Ya existe una publicación activa de este inmueble para esa operación");
      case "ListingTranslation_tenant_locale_slug_key":
        throw conflict("No se pudo asignar la dirección web de la publicación. Intente de nuevo.");
      case "Property_neighborhood_visible_check":
        throw validationError([{ field: "neighborhoodId", message: NEIGHBORHOOD_INVALID }]);
      case "Listing_agent_fkey":
        throw validationError([{ field: "agentId", message: AGENT_INVALID }]);
      case "Listing_property_fkey":
        throw conflict("El inmueble tiene publicaciones");
    }
    if (info.sqlState === "23505") throw conflict("El dato ya existe");
  }
  throw error;
}

/** Mismo mensaje para un barrio inexistente, pendiente de otro tenant o de otra localidad: sin oraculo. */
export const NEIGHBORHOOD_INVALID = "El barrio no es válido para esa localidad";
/** Mismo mensaje para un agente inexistente, de otro tenant, inactivo o sin rol de agente. */
export const AGENT_INVALID = "El agente no es válido";
