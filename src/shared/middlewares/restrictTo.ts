import type { UserRole } from "@smartprop/shared";
import type { RequestHandler } from "express";
import { forbidden } from "../http/errors.js";
import { requireSession } from "../http/locals.js";

/**
 * Autorizacion por rol (D10, L01 A3-A4). Lee el rol YA revalidado contra la DB por `authenticate`,
 * no el del token. Rol no permitido: 403. La decision no depende del recurso pedido, asi que no revela
 * nada de otros tenants (un recurso ajeno responde 404 mas adelante, en el servicio).
 */
export function restrictTo(...roles: UserRole[]): RequestHandler {
  const allowed = new Set<UserRole>(roles);
  return (_req, res, next) => {
    const { role } = requireSession(res);
    next(allowed.has(role) ? undefined : forbidden());
  };
}
