import { CodedError, validationError } from "../../shared/http/errors.js";
import { databaseErrorInfo } from "../../shared/errorlog/db-error.js";

export const conflict = (message: string): CodedError => new CodedError(message, 409, "CONFLICT");

/** Mismo mensaje para una publicacion inexistente, de otro tenant o ya no disponible: sin oraculo. */
export const LISTING_REF_INVALID = "La publicación no es válida";

/** 409 `INVALID_TRANSITION`: la arista no existe en la maquina de estados de la nota. */
export const invalidTransition = (): CodedError =>
  new CodedError("La nota no puede pasar a ese estado desde el actual", 409, "INVALID_TRANSITION");

/**
 * Traduce los errores de la base que el servicio no pudo prevenir (carreras entre requests) a la respuesta correcta, para
 * que nunca lleguen al cliente como 500. Solo mira SQLSTATE y nombre de constraint: nunca el mensaje original (puede
 * repetir el valor rechazado). Lo demas se relanza tal cual.
 */
export function translateDbError(error: unknown): never {
  const info = databaseErrorInfo(error);
  if (info) {
    switch (info.constraint) {
      case "PostTranslation_tenant_locale_slug_key":
        throw conflict("No se pudo asignar la dirección web de la nota. Intente de nuevo.");
      case "PostTranslation_slug_frozen_check":
        throw conflict("La dirección web de una nota ya publicada no cambia");
      case "Post_transition_check":
      case "Post_insert_draft_check":
        throw invalidTransition();
      case "Post_cover_folder_check":
        throw validationError([
          {
            field: "coverCloudinaryId",
            message: "La portada tiene que ser una imagen subida al blog de la inmobiliaria",
          },
        ]);
      case "PostListing_listing_fkey":
        throw validationError([{ field: "listingIds", message: LISTING_REF_INVALID }]);
      case "Post_author_fkey":
        throw conflict("El autor ya no existe");
    }
    if (info.sqlState === "23505") throw conflict("El dato ya existe");
  }
  throw error;
}
