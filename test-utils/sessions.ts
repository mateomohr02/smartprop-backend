import type { Client } from "pg";

/**
 * Garantiza una sesion viva (una familia de `RefreshToken` sin revocar) por cada usuario sembrado y
 * devuelve `userId -> familyId`. Desde M1-04 `authenticate` exige que la sesion del `sid` siga viva, asi
 * que un access token de prueba necesita una fila detras. Se siembra como `migrator` (BYPASSRLS).
 */
export async function ensureSessions(migrator: Client): Promise<Map<string, string>> {
  await migrator.query(
    `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt","mfaVerifiedAt")
     SELECT u."id", u."tenantId", 'session-' || u."id", gen_random_uuid(), now() + interval '30 days',
            CASE WHEN u."role" = 'superadmin' THEN now() END
     FROM "User" u
     WHERE NOT EXISTS (
       SELECT 1 FROM "RefreshToken" r
       WHERE r."userId" = u."id" AND r."revokedAt" IS NULL AND r."expiresAt" > now()
     )`,
  );
  const { rows } = await migrator.query<{ userId: string; familyId: string }>(
    `SELECT DISTINCT ON ("userId") "userId", "familyId" FROM "RefreshToken"
     WHERE "revokedAt" IS NULL AND "expiresAt" > now() ORDER BY "userId", "createdAt"`,
  );
  return new Map(rows.map((row) => [row.userId, row.familyId]));
}
