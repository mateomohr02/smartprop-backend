import type { RequestHandler } from "express";
import { notFound } from "../http/errors.js";
import { isUuid } from "../tenancy/with-context.js";

/**
 * Un ID de recurso que no es UUID no puede existir: 404 (el mismo que un recurso ajeno), en vez de
 * dejar que la base falle con un error de sintaxis (500).
 */
export function requireUuidParam(...params: string[]): RequestHandler {
  return (req, _res, next) => {
    for (const name of params) {
      if (!isUuid(req.params[name])) {
        next(notFound());
        return;
      }
    }
    next();
  };
}
