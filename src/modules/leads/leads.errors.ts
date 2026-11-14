import { CodedError, validationError } from "../../shared/http/errors.js";
import { databaseErrorInfo } from "../../shared/errorlog/db-error.js";

export const conflict = (message: string): CodedError => new CodedError(message, 409, "CONFLICT");

/** Mismo mensaje para una publicacion inexistente, de otro tenant o en borrador: sin oraculo de existencia. */
export const LISTING_INVALID = "La publicación no es válida";
/** Mismo mensaje para un usuario inexistente, de otro tenant, inactivo o sin rol de agente. */
export const AGENT_INVALID = "El usuario no es válido";
/** Mismo mensaje para un telefono que no puede serlo (la forma ya la valida shared; esto es el chequeo con `libphonenumber`). */
export const PHONE_INVALID = "Ingresá un teléfono válido";

export const listingInvalid = (): CodedError =>
  validationError([{ field: "listingId", message: LISTING_INVALID }]);
export const agentInvalid = (field: string): CodedError =>
  validationError([{ field, message: AGENT_INVALID }]);
export const phoneInvalid = (): CodedError =>
  validationError([{ field: "phone", message: PHONE_INVALID }]);

/**
 * Traduce los errores de la base que el servicio no pudo prevenir (carreras entre requests) a la respuesta
 * correcta, para que nunca lleguen al cliente como 500. Solo mira SQLSTATE y nombre de constraint: nunca el
 * mensaje original (puede repetir el valor rechazado, que es un dato personal). Lo demas se relanza tal cual.
 */
export function translateDbError(error: unknown): never {
  const info = databaseErrorInfo(error);
  if (info) {
    switch (info.constraint) {
      case "Lead_open_contact_listing_key":
        throw conflict("Ya hay un lead abierto para este contacto y esta publicación");
      case "Lead_listing_fkey":
      case "Visit_listing_fkey":
        throw listingInvalid();
      case "Lead_assignedUser_fkey":
        throw agentInvalid("assignedUserId");
      case "Visit_agent_fkey":
        throw agentInvalid("agentId");
    }
    if (info.sqlState === "23505") throw conflict("El dato ya existe");
  }
  throw error;
}
