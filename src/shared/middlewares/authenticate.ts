import type { TenantStatus, UserRole } from "@smartprop/shared";
import type { RequestHandler } from "express";
import { literal, Op, type Sequelize } from "sequelize";
import { RefreshTokenModel } from "../../db/models/refresh-token.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { UserModel } from "../../db/models/user.model.js";
import type { Clock } from "../clock/index.js";
import { forbidden, unauthorized } from "../http/errors.js";
import type { JwtService } from "../jwt/index.js";
import { createTenantTransactionMiddleware } from "../tenancy/middleware.js";
import { catchAsync } from "../utils/catchAsync.js";
import { compose } from "./compose.js";

export interface AuthenticateOptions {
  jwt: JwtService;
  sequelize: Sequelize;
  clock: Clock;
  /**
   * Superficie que se protege: `panel` solo admite usuarios de un tenant; `admin` solo al superadmin.
   * Un token con la `aud` equivocada responde 403 antes de abrir ninguna transaccion.
   */
  audience: "panel" | "admin";
}

const BEARER = /^Bearer ([A-Za-z0-9._-]+)$/;

/**
 * `authenticate` (L01 A1-A2). El servidor de SmartProp lee la cookie httpOnly y manda el JWT en el
 * header `Authorization: Bearer` (arquitectura.md, limite 2); la API no lee cookies aca, asi que no hay
 * CSRF ni sesion implicita. Pasos, en este orden:
 *  1. Verifica el JWT (firma HS256 canonica, vigencia, `aud` de la superficie, coherencia de claims).
 *     Firma o vigencia invalidas: 401 generico. `aud` de otra superficie: 403.
 *  2. Abre la transaccion con el contexto que sale del TOKEN verificado (tenant, o superadmin con su
 *     `userId`); nunca de un header o del body. Para el superadmin, `app.role`/`app.user_id` quedan
 *     fijados solo si la firma es valida (nadie puede pedirlos) y NINGUN handler corre hasta el paso 3.
 *  3. Revalida contra la DB, ya bajo RLS: el usuario existe, esta activo y pertenece al tenant del
 *     token; el tenant existe; **la sesion (`sid` = familia de refresh tokens) sigue viva**: un refresh
 *     no revocado ni vencido. Revocar la sesion (logout, reutilizacion de un refresh), desactivar al
 *     usuario o cambiar la contrasena (revoca todas las sesiones) invalida al instante los access
 *     tokens ya emitidos. Superadmin: ademas debe tener TOTP configurado (el 2FA ya se valido al emitir
 *     el token: `mfa` solo se firma tras verificar el codigo). El rol de autorizacion es el de la DB,
 *     no el del token. Falla: 401.
 * Renovar un token vencido (refresh) es del modulo `auth`, no de este middleware.
 */
export function authenticate(options: AuthenticateOptions): RequestHandler {
  const { jwt, sequelize, clock, audience } = options;

  const verifyToken: RequestHandler = (req, res, next) => {
    const match = BEARER.exec(req.get("authorization") ?? "");
    const claims = match?.[1] ? jwt.verify(match[1]) : null;
    if (!claims) {
      next(unauthorized());
      return;
    }
    if (claims.aud !== audience) {
      next(forbidden());
      return;
    }
    res.locals.actor =
      claims.role === "superadmin" || claims.tid === null
        ? { kind: "superadmin", userId: claims.sub }
        : { kind: "tenant", tenantId: claims.tid };
    // Lo declarado por el token; la sesion definitiva la fija `revalidate` tras mirar la DB.
    res.locals.session = {
      userId: claims.sub,
      tenantId: claims.tid,
      role: claims.role,
      sid: claims.sid,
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

    // Solo las columnas necesarias: ni el hash de contrasena ni el secreto TOTP se cargan; para saber
    // si hay TOTP se pregunta `IS NOT NULL` en la base.
    const user = await UserModel.findOne({
      where: isSuperadmin
        ? { id: claimed.userId }
        : { id: claimed.userId, tenantId: claimed.tenantId as string },
      attributes: [
        "id",
        "tenantId",
        "role",
        "isActive",
        [literal(`("totpSecretEnc" IS NOT NULL)`), "hasTotp"],
      ],
    });
    if (
      !user ||
      !user.isActive ||
      (isSuperadmin ? user.role !== "superadmin" : user.tenantId !== claimed.tenantId) ||
      (isSuperadmin && user.get("hasTotp") !== true)
    ) {
      next(unauthorized());
      return;
    }

    // La sesion sigue viva: algun refresh de la familia sin revocar y sin vencer.
    const liveSession = await RefreshTokenModel.findOne({
      where: isSuperadmin
        ? {
            userId: claimed.userId,
            familyId: claimed.sid,
            revokedAt: null,
            expiresAt: { [Op.gt]: clock.now() },
          }
        : {
            tenantId: claimed.tenantId as string,
            userId: claimed.userId,
            familyId: claimed.sid,
            revokedAt: null,
            expiresAt: { [Op.gt]: clock.now() },
          },
      attributes: ["id", [literal(`("mfaVerifiedAt" IS NOT NULL)`), "mfaVerified"]],
    });
    // B3 · el superadmin necesita una sesion que paso el 2FA (la marca la escribe solo `login/2fa`). No basta
    // con tener un refresh vivo ni con que el JWT diga `mfa`.
    if (!liveSession || (isSuperadmin && liveSession.get("mfaVerified") !== true)) {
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
      sid: claimed.sid,
      tenantStatus,
    };
    next();
  });

  return compose(verifyToken, openTransaction, revalidate);
}
