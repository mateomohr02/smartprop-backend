import type { RequestHandler } from "express";
import { requireSite } from "../http/locals.js";

/**
 * Estados en los que el sitio publico NO esta disponible (L01 P2, L11): `site_suspended` y `canceled`
 * (dia 15 en adelante) y `purged` (datos anonimizados). `blocked` y `past_due` mantienen el sitio online
 * (D11); `provisioning` permite la vista previa del onboarding.
 */
const SITE_UNAVAILABLE: ReadonlySet<string> = new Set(["site_suspended", "canceled", "purged"]);

/** Segundos del `Retry-After` de la respuesta 503 (L11). El diseño no fija el valor: ver reporte. */
export const SITE_UNAVAILABLE_RETRY_AFTER_SECONDS = 3600;

/**
 * `validateTenant` (L01, ruta publica): despues de verificar la firma, el tenant debe estar operativo.
 * Si no, 503 "no disponible" con `Retry-After`. Se responde directo y no via errorHandler: no es una
 * falla del servidor (no debe escribirse en ErrorLog ni disparar avisos) y asi conserva su `code`.
 */
export function validateTenant(): RequestHandler {
  return (_req, res, next) => {
    const site = requireSite(res);
    if (SITE_UNAVAILABLE.has(site.tenantStatus)) {
      res.status(503).set("Retry-After", String(SITE_UNAVAILABLE_RETRY_AFTER_SECONDS)).json({
        status: "error",
        message: "Servicio no disponible",
        code: "SERVICE_UNAVAILABLE",
      });
      return;
    }
    next();
  };
}
