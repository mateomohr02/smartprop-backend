import type { RequestHandler } from "express";
import type { z } from "zod";
import { validationError } from "../http/errors.js";

/**
 * Valida `req.body` con un schema Zod de `packages/shared` (L01). Si falla: 422 con el detalle por
 * campo (`errors: [{ field, message }]`). Si pasa, `req.body` queda con el dato YA parseado (el schema
 * descarta los campos que no declara).
 *
 * La conversion del error se hace aca y no en el errorHandler: asi no depende de que el `ZodError`
 * venga de la misma instancia de Zod que usa la API.
 */
export function validateBody(schema: z.ZodType): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      next(
        validationError(
          result.error.issues.map((issue) => ({
            field: issue.path.join("."),
            message: issue.message,
          })),
        ),
      );
      return;
    }
    req.body = result.data;
    next();
  };
}
