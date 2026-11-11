import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "./context.js";

/**
 * Columnas de la migracion 011 que no estan en los modelos de `db/models`: `RefreshToken.mfaVerifiedAt` y
 * `User.totpLastStep`. Se acceden con SQL parametrizado DENTRO de la transaccion del contexto que abrio el
 * llamador (`requireContext`): el `SET LOCAL app.*` ya esta fijado y RLS sigue aplicando (el superadmin solo
 * ve y modifica sus propias filas; la clave siempre viaja por `bind`, nunca interpolada).
 */

/** Marca una sesion como verificada con 2FA (la escribe `login/2fa` tras validar el codigo; la rotacion la hereda). */
export async function markSessionMfa(
  sequelize: Sequelize,
  tokenId: string,
  at: Date,
): Promise<void> {
  await sequelize.query(`UPDATE "RefreshToken" SET "mfaVerifiedAt" = $1 WHERE "id" = $2`, {
    bind: [at, tokenId],
    transaction: requireContext().transaction,
    type: QueryTypes.UPDATE,
  });
}

/** Instante en que el refresh token (y con el, su sesion) paso el 2FA, o `null` si no lo hizo. */
export async function readSessionMfa(sequelize: Sequelize, tokenId: string): Promise<Date | null> {
  const rows = await sequelize.query<{ mfaVerifiedAt: Date | null }>(
    `SELECT "mfaVerifiedAt" FROM "RefreshToken" WHERE "id" = $1`,
    { bind: [tokenId], transaction: requireContext().transaction, type: QueryTypes.SELECT },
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
