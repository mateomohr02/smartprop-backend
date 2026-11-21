import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "./context.js";

/**
 * Columnas de la migracion 011 que no estan en los modelos de `db/models`: `RefreshToken.mfaVerifiedAt` y
 * `User.totpLastStep` (y, desde la 052, `User.googleSub`, D28). Se acceden con SQL parametrizado DENTRO de la transaccion del contexto que abrio el
 * llamador (`requireContext`): el `SET LOCAL app.*` ya esta fijado y RLS sigue aplicando (el superadmin solo
 * ve y modifica sus propias filas; la clave siempre viaja por `bind`, nunca interpolada).
 */

/**
 * Marca una sesion como verificada con 2FA (la escribe `login/2fa` tras validar el codigo; la rotacion la hereda).
 * Ademas de RLS, la consulta exige que el token sea del usuario (`userId`): una segunda barrera si un `tokenId`
 * ajeno llegara hasta aca.
 */
export async function markSessionMfa(
  sequelize: Sequelize,
  tokenId: string,
  userId: string,
  at: Date,
): Promise<void> {
  await sequelize.query(
    `UPDATE "RefreshToken" SET "mfaVerifiedAt" = $1 WHERE "id" = $2 AND "userId" = $3`,
    {
      bind: [at, tokenId, userId],
      transaction: requireContext().transaction,
      type: QueryTypes.UPDATE,
    },
  );
}

/** Instante en que el refresh token (y con el, su sesion) paso el 2FA, o `null` si no lo hizo. */
export async function readSessionMfa(
  sequelize: Sequelize,
  tokenId: string,
  userId: string,
): Promise<Date | null> {
  const rows = await sequelize.query<{ mfaVerifiedAt: Date | null }>(
    `SELECT "mfaVerifiedAt" FROM "RefreshToken" WHERE "id" = $1 AND "userId" = $2`,
    { bind: [tokenId, userId], transaction: requireContext().transaction, type: QueryTypes.SELECT },
  );
  return rows[0]?.mfaVerifiedAt ?? null;
}

/**
 * Acepta el paso TOTP solo si es MAYOR que el ultimo usado por el superadmin (compare-and-set atomico:
 * dos pedidos con el mismo paso, o con uno anterior, no pasan ambos). `false` si no avanza.
 */
export async function advanceTotpStep(
  sequelize: Sequelize,
  userId: string,
  step: number,
): Promise<boolean> {
  const rows = await sequelize.query<{ id: string }>(
    `UPDATE "User" SET "totpLastStep" = $1
     WHERE "id" = $2 AND "role" = 'superadmin' AND ("totpLastStep" IS NULL OR "totpLastStep" < $1)
     RETURNING "id"`,
    { bind: [step, userId], transaction: requireContext().transaction, type: QueryTypes.SELECT },
  );
  return rows.length === 1;
}

// --- D28 · `User.googleSub` (migracion 052): acotado por `tenantId` ademas de RLS. ---

/** `sub` de Google vinculado al usuario, o `null` si no tiene vinculo. */
export async function readGoogleSub(
  sequelize: Sequelize,
  userId: string,
  tenantId: string,
): Promise<string | null> {
  const rows = await sequelize.query<{ googleSub: string | null }>(
    `SELECT "googleSub" FROM "User" WHERE "id" = $1 AND "tenantId" = $2`,
    {
      bind: [userId, tenantId],
      transaction: requireContext().transaction,
      type: QueryTypes.SELECT,
    },
  );
  return rows[0]?.googleSub ?? null;
}

/**
 * Guarda el `sub` solo si el usuario todavia no tiene vinculo (compare-and-set atomico: dos callbacks simultaneos no
 * pisan un vinculo). `true` si lo guardo. Si el `sub` ya pertenece a OTRO usuario, el indice unico lanza una violacion
 * (23505) que el llamador trata como rechazo.
 */
export async function linkGoogleSub(
  sequelize: Sequelize,
  userId: string,
  tenantId: string,
  sub: string,
): Promise<boolean> {
  const rows = await sequelize.query<{ id: string }>(
    `UPDATE "User" SET "googleSub" = $1, "updatedAt" = now()
     WHERE "id" = $2 AND "tenantId" = $3 AND "googleSub" IS NULL
     RETURNING "id"`,
    {
      bind: [sub, userId, tenantId],
      transaction: requireContext().transaction,
      type: QueryTypes.SELECT,
    },
  );
  return rows.length === 1;
}
