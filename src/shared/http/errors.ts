import type { ErrorCode } from "@smartprop/shared";
import { AppError, type ErrorDetail } from "../errors/AppError.js";

/** `AppError` con `code` estable (el errorHandler lo copia al sobre de error). */
export class CodedError extends AppError {
  readonly code: ErrorCode;

  constructor(message: string, statusCode: number, code: ErrorCode, errors?: ErrorDetail[]) {
    super(message, statusCode, errors);
    this.name = "CodedError";
    this.code = code;
  }
}

/** 401: sin token, token invalido o vencido, o sesion que ya no es valida. Mensaje unico. */
export const unauthorized = (): CodedError => new CodedError("No autenticado", 401, "UNAUTHORIZED");

/** 403: el rol no alcanza (L01, A4). */
export const forbidden = (): CodedError => new CodedError("No autorizado", 403, "FORBIDDEN");

/**
 * 404 para un recurso que no existe O que es de otro tenant (D15 punto 3). El mensaje es el mismo que
 * el de una ruta inexistente: no se puede distinguir un caso del otro. Nunca responder 403 aca.
 */
export const notFound = (): CodedError => new CodedError("Recurso no encontrado", 404, "NOT_FOUND");

/** 403 `SUBSCRIPTION_BLOCKED`: el front lo traduce a la pantalla de pago (D15 punto 5). */
export const subscriptionBlocked = (): CodedError =>
  new CodedError("Suscripcion bloqueada", 403, "SUBSCRIPTION_BLOCKED");

/** 403 `FEATURE_NOT_AVAILABLE`: el plan no incluye la funcionalidad. */
export const featureNotAvailable = (): CodedError =>
  new CodedError("La funcionalidad no esta incluida en el plan", 403, "FEATURE_NOT_AVAILABLE");

/** 422 con el detalle por campo (L01, validateBody). */
export const validationError = (errors: ErrorDetail[]): CodedError =>
  new CodedError("Datos invalidos", 422, "VALIDATION_ERROR", errors);
