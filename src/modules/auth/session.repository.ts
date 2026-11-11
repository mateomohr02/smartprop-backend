import { randomUUID } from "node:crypto";
import { RefreshTokenModel } from "../../db/models/refresh-token.model.js";
import { generateOpaqueToken, hashToken } from "../../shared/crypto/index.js";

/**
 * Acceso a `RefreshToken` dentro del contexto abierto por el llamador. Una sesion es una FAMILIA de
 * refresh tokens (`familyId`): cada refresh rota el token pero conserva la familia. El `sid` de los
 * access tokens es el `familyId`, asi revocar la familia invalida tambien los access tokens vivos.
 *
 * Contexto de tenant: el guard exige `tenantId` en el `where`. Contexto de superadmin: exige `userId`
 * (sus unicas filas; `tenantId` nulo).
 */
export interface Principal {
  userId: string;
  /** Nulo solo para el superadmin. */
  tenantId: string | null;
}

/** Filtro de propiedad: siempre acota por tenant (o por usuario, en el caso del superadmin). */
export function ownerWhere(
  principal: Principal,
): { tenantId: string; userId: string } | { userId: string } {
  return principal.tenantId
    ? { tenantId: principal.tenantId, userId: principal.userId }
    : { userId: principal.userId };
}

export interface NewRefreshToken {
  /** Valor en claro: va a la cookie; la base solo guarda su hash. */
  token: string;
  id: string;
  familyId: string;
  expiresAt: Date;
}

/** Crea un refresh token. Sin `familyId` abre una sesion nueva. */
export async function insertRefreshToken(
  principal: Principal,
  options: { familyId?: string; expiresAt: Date },
): Promise<NewRefreshToken> {
  const token = generateOpaqueToken();
  const familyId = options.familyId ?? randomUUID();
  const row = await RefreshTokenModel.create({
    userId: principal.userId,
    tenantId: principal.tenantId,
    tokenHash: hashToken(token),
    familyId,
    expiresAt: options.expiresAt,
  });
  return { token, id: row.id, familyId, expiresAt: options.expiresAt };
}

/** Revoca todos los tokens aun vigentes de UNA sesion. Devuelve cuantos revoco. */
export async function revokeFamily(
  principal: Principal,
  familyId: string,
  now: Date,
): Promise<number> {
  const [count] = await RefreshTokenModel.update(
    { revokedAt: now },
    { where: { ...ownerWhere(principal), familyId, revokedAt: null } },
  );
  return count;
}

/** Revoca TODAS las sesiones del usuario (desactivacion, cambio de contrasena). */
export async function revokeAllSessions(principal: Principal, now: Date): Promise<void> {
  await RefreshTokenModel.update(
    { revokedAt: now },
    { where: { ...ownerWhere(principal), revokedAt: null } },
  );
}
