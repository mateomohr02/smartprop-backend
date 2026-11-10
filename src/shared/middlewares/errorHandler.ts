import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import { AppError, type ErrorDetail } from "../errors/AppError.js";

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(new AppError("Recurso no encontrado", 404));
};

function hasHttpStatus(error: unknown): error is { status: number } {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number" &&
    error.status >= 400 &&
    error.status < 500
  );
}

/** Traduce cualquier error a la forma estandar. Nunca filtra stack ni detalles internos en produccion. */
export function createErrorHandler(options: { isProduction: boolean }): ErrorRequestHandler {
  return (error: unknown, req, res, _next) => {
    let statusCode = 500;
    let message = "Error interno del servidor";
    let errors: ErrorDetail[] | undefined;

    if (error instanceof AppError) {
      statusCode = error.statusCode;
      message = error.message;
      errors = error.errors;
    } else if (error instanceof ZodError) {
      statusCode = 400;
      message = "Datos invalidos";
      errors = error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      }));
    } else if (hasHttpStatus(error)) {
      // Errores del parser de Express (JSON malformado, payload demasiado grande, etc.).
      statusCode = error.status;
      message = "Solicitud invalida";
    }

    if (statusCode >= 500) {
      // Solo tipo de error y ruta: sin mensaje, body ni datos personales.
      req.log?.error(
        { errorName: error instanceof Error ? error.name : "unknown", path: req.path },
        "unhandled error",
      );
    }

    const body: Record<string, unknown> = {
      status: statusCode < 500 ? "fail" : "error",
      message,
    };
    if (errors) body.errors = errors;
    if (!options.isProduction && statusCode >= 500 && error instanceof Error) {
      body.stack = error.stack;
    }
    res.status(statusCode).json(body);
  };
}
