import type { TenantStatus, UserRole } from "@smartprop/shared";
import type { RequestHandler } from "express";
import type { Sequelize } from "sequelize";
import { TenantModel } from "../../db/models/tenant.model.js";
import { UserModel } from "../../db/models/user.model.js";
import { forbidden, unauthorized } from "../http/errors.js";
import type { JwtService } from "../jwt/index.js";
import { createTenantTransactionMiddleware } from "../tenancy/middleware.js";
import { catchAsync } from "../utils/catchAsync.js";
import { compose } from "./compose.js";

export interface AuthenticateOptions {
  jwt: JwtService;
  sequelize: Sequelize;
  /**
   * Superficie que se protege: `panel` solo admite usuarios de un tenant; `admin` solo al superadmin.
   * Un token del tipo equivocado responde 403 antes de abrir ninguna transaccion.
   */
  audience: "panel" | "admin";
}

const BEARER = /^Bearer ([A-Za-z0-9._-]+)$/;

/**
 * `authenticate` (L01 A1-A2). El servidor de SmartProp lee la cookie httpOnly y manda el JWT en el
 * header `Authorization: Bearer` (arquitectura.md, limite 2); la API no lee cookies, asi que no hay
 * CSRF ni sesion implicita. Pasos, en este orden:
 *  1. Verifica el JWT (firma HS256, vigencia, coherencia de claims). Cualquier falla: 401 generico.
 *  2. Abre la transaccion con el contexto que sale del TOKEN verificado (tenant, o superadmin con su
 *     `userId`); nunca de un header o del body.
 *  3. Revalida contra la DB, ya bajo RLS: el usuario existe, esta activo y pertenece al tenant del
 *     token, y el tenant existe. El rol de autorizacion es el de la DB, no el del token (un cambio de
 *     rol o una baja rigen de inmediato). Falla: 401.
 * Renovar un token vencido (refresh) es del modulo `auth`, no de este middleware.
 */
export function authenticate(options: AuthenticateOptions): RequestHandler {
  const { jwt, sequelize, audience } = options;

  const verifyToken: RequestHandler = (req, res, next) => {
    const match = BEARER.exec(req.get("authorization") ?? "");
    const claims = match?.[1] ? jwt.verify(match[1]) : null;
    if (!claims) {
      next(unauthorized());
      return;
    }
    const isSuperadmin = claims.role === "superadmin";
    if (isSuperadmin !== (audience === "admin")) {
      next(forbidden());
      return;
    }
    res.locals.actor =
      isSuperadmin || claims.tid === null
        ? { kind: "superadmin", userId: claims.sub }
        : { kind: "tenant", tenantId: claims.tid };
    // El usuario del token se guarda para la revalidacion; la sesion definitiva la fija `revalidate`.
    res.locals.session = {
      userId: claims.sub,
      tenantId: claims.tid,
      role: claims.role,
      tenantStatus: null,
    };
    next();
  };

  // Con el token ya verificado: sin actor no hay transaccion (`resolveActor` -> 401).
  const openTransaction = createTenantTransactionMiddleware({
    sequelize,
    resolveActor: (_req, res) => res.locals.actor,
  });

  const revalidate: RequestHandler = catchAsync(async (_req, res, next) => {
    const claimed = res.locals.session;
    if (!claimed) {
      next(unauthorized());
      return;
    }
    const isSuperadmin = claimed.role === "superadmin";

    // Solo las columnas necesarias: el hash de contraseña y el secreto TOTP nunca se cargan aca.
    const user = await UserModel.findOne({
      where: isSuperadmin
        ? { id: claimed.userId }
        : { id: claimed.userId, tenantId: claimed.tenantId as string },
      attributes: ["id", "tenantId", "role", "isActive"],
    });
    if (
      !user ||
      !user.isActive ||
      (isSuperadmin ? user.role !== "superadmin" : user.tenantId !== claimed.tenantId)
    ) {
      next(unauthorized());
      return;
    }

    let tenantStatus: TenantStatus | null = null;
    if (!isSuperadmin) {
      const tenant = await TenantModel.findOne({
        where: { id: claimed.tenantId as string },
        attributes: ["id", "status"],
      });
      if (!tenant) {
        next(unauthorized());
        return;
      }
      tenantStatus = tenant.status;
    }

    const role: UserRole = user.role;
    res.locals.session = {
      userId: user.id,
      tenantId: user.tenantId,
      role,
      tenantStatus,
    };
    next();
  });

  return compose(verifyToken, openTransaction, revalidate);
}
