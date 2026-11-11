import type { Client } from "pg";

export interface SeededTenant {
  id: string;
  slug: string;
  ownerId: string;
  ownerEmail: string;
  agentId: string;
  agentEmail: string;
  refreshTokenId: string;
  refreshTokenHash: string;
  invitationId: string;
  invitationHash: string;
  resetId: string;
  resetHash: string;
  auditId: string;
  errorLogId: string;
  outboxId: string;
  siteKey: string;
}

export interface SeedResult {
  a: SeededTenant;
  b: SeededTenant;
  superadminId: string;
  superadminEmail: string;
  superadminRefreshHash: string;
}

async function id(client: Client, sql: string, params: unknown[]): Promise<string> {
  const { rows } = await client.query<{ id: string }>(sql, params);
  return rows[0]!.id;
}

async function seedTenant(client: Client, key: "a" | "b"): Promise<SeededTenant> {
  const slug = `inmo-${key}`;
  const siteKey = `enc:site-key-${key}`;
  const tenantId = await id(
    client,
    `INSERT INTO "Tenant" ("slug","timezone","status","siteApiKeyEnc")
     VALUES ($1,'America/Argentina/Cordoba','active',$2) RETURNING "id"`,
    [slug, siteKey],
  );
  const user = (role: string, email: string) =>
    id(
      client,
      `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
       VALUES ($1,$2,$3,$3,$5,$4) RETURNING "id"`,
      [tenantId, role, email, `hash-de-prueba-${key}`, `Usuario ${role} ${key}`],
    );
  const ownerEmail = `owner-${key}@example.com`;
  const agentEmail = `owner-${key}2@example.com`;
  const ownerId = await user("owner", ownerEmail);
  const agentId = await user("agent", agentEmail);

  const refreshTokenHash = `rt-hash-${key}`;
  const refreshTokenId = await id(
    client,
    `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt")
     VALUES ($1,$2,$3,gen_random_uuid(), now() + interval '30 days') RETURNING "id"`,
    [ownerId, tenantId, refreshTokenHash],
  );
  const invitationHash = `inv-hash-${key}`;
  const invitationId = await id(
    client,
    `INSERT INTO "Invitation" ("tenantId","emailNorm","name","role","tokenHash","expiresAt")
     VALUES ($1,$2,$4,'agent',$3, now() + interval '7 days') RETURNING "id"`,
    [tenantId, `invitado-${key}@example.com`, invitationHash, `Invitado ${key}`],
  );
  const resetHash = `reset-hash-${key}`;
  const resetId = await id(
    client,
    `INSERT INTO "PasswordResetToken" ("tenantId","userId","tokenHash","expiresAt")
     VALUES ($1,$2,$3, now() + interval '30 minutes') RETURNING "id"`,
    [tenantId, ownerId, resetHash],
  );
  const auditId = await id(
    client,
    `INSERT INTO "AuditLog" ("tenantId","userId","entity","entityId","action")
     VALUES ($1,$2,'User',$2,'create') RETURNING "id"`,
    [tenantId, ownerId],
  );
  const errorLogId = await id(
    client,
    `INSERT INTO "ErrorLog" ("fingerprint","source","errorType","message","tenantId")
     VALUES ($1,'api','Error','mensaje filtrado',$2) RETURNING "id"`,
    [`fp-${key}`, tenantId],
  );
  const outboxId = await id(
    client,
    `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey","payload")
     VALUES ($1,'revalidate',$2,'{}'::jsonb) RETURNING "id"`,
    [tenantId, `seed:${key}:revalidate`],
  );
  return {
    id: tenantId,
    slug,
    ownerId,
    ownerEmail,
    agentId,
    agentEmail,
    refreshTokenId,
    refreshTokenHash,
    invitationId,
    invitationHash,
    resetId,
    resetHash,
    auditId,
    errorLogId,
    outboxId,
    siteKey,
  };
}

/**
 * Siembra dos tenants completos (A y B) y un superadmin con filas sin tenant. Recibe un cliente del rol
 * `migrator` (dueño con BYPASSRLS): es el unico modo de crear filas sin tenant, y solo se usa para
 * sembrar; las aserciones de aislamiento se hacen siempre como `app`.
 */
export async function seedTwoTenants(migrator: Client): Promise<SeedResult> {
  const a = await seedTenant(migrator, "a");
  const b = await seedTenant(migrator, "b");

  const superadminEmail = "root@example.com";
  const superadminId = await id(
    migrator,
    `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash","totpSecretEnc")
     VALUES (NULL,'superadmin',$1,$1,'Root','hash-root','enc:totp') RETURNING "id"`,
    [superadminEmail],
  );
  const superadminRefreshHash = "rt-hash-root";
  await migrator.query(
    `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt","mfaVerifiedAt")
     VALUES ($1,NULL,$2,gen_random_uuid(), now() + interval '30 days', now())`,
    [superadminId, superadminRefreshHash],
  );
  // Filas fuera de tenant (D20 no define quien las lee; ver "Dudas" del reporte de M1-03).
  await migrator.query(
    `INSERT INTO "AuditLog" ("tenantId","entity","entityId","action")
     VALUES (NULL,'Tenant',gen_random_uuid(),'create')`,
  );
  await migrator.query(
    `INSERT INTO "ErrorLog" ("fingerprint","source","errorType","message")
     VALUES ('fp-null','api','Error','sin tenant')`,
  );
  await migrator.query(
    `INSERT INTO "OutboxJob" ("type","idempotencyKey") VALUES ('admin_alert','seed:null')`,
  );
  return { a, b, superadminId, superadminEmail, superadminRefreshHash };
}
