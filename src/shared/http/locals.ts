import type { TenantStatus, UserRole } from "@smartprop/shared";
import type { Response } from "express";
import type { RequestActor } from "../tenancy/middleware.js";

/**
 * Estado que los middlewares dejan en `res.locals`. Todo sale de la firma o del token YA verificados
 * (nunca del body, la URL ni headers del navegador).
 */

/** Sesion del panel o del backoffice, ya revalidada contra la DB. */
export interface SessionLocals {
  userId: string;
  /** Nulo solo para el superadmin. */
  tenantId: string | null;
  role: UserRole;
  /** Sesion (familia de refresh tokens) a la que pertenece el access token; ya verificada viva. */
  sid: string;
  /** Estado del tenant leido bajo contexto; nulo para el superadmin. */
  tenantStatus: TenantStatus | null;
}

/** Sitio que firmo el request publico. */
export interface SiteLocals {
  tenantId: string;
  tenantStatus: string;
  /**
   * IP del visitante que el sitio manda dentro de la firma (`x-sp-client-ip`). Solo en memoria: sirve de clave
   * de rate limit; nunca se guarda ni se loguea. Ausente si el sitio no la manda.
   */
  clientIp?: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      /** Actor autenticado para abrir la transaccion de tenant. */
      actor?: RequestActor;
      session?: SessionLocals;
      site?: SiteLocals;
      /** Contacto comercial (M10-02): IP del visitante con firma valida del servidor de SmartProp. Solo en memoria. */
      verifiedClientIp?: string;
    }
  }
}

/** Sesion del request o lanza: un handler de panel/admin siempre corre despues de `authenticate`. */
export function requireSession(res: Response): SessionLocals {
  const session = res.locals.session;
  if (!session) throw new Error("requireSession: el request no paso por authenticate");
  return session;
}

export function requireSite(res: Response): SiteLocals {
  const site = res.locals.site;
  if (!site) throw new Error("requireSite: el request no paso por validateSiteSignature");
  return site;
}
