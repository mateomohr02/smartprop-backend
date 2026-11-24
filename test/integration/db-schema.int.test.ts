import {
  ASSIGNABLE_ROLES,
  OUTBOX_JOB_STATUSES,
  OUTBOX_JOB_TYPES,
  TENANT_STATUSES,
  USER_ROLES,
} from "@smartprop/shared";
import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ERROR_LOG_STATUSES, ERROR_SOURCES } from "@smartprop/shared";
import {
  AuditLogModel,
  ErrorLogModel,
  InvitationModel,
  LoginRateLimitModel,
  OutboxJobModel,
  PasswordResetTokenModel,
  RefreshTokenModel,
  TenantModel,
  UserModel,
  initModels,
} from "../../src/db/models/index.js";
import {
  MIGRATION_NAMES,
  connectSequelize,
  migrateDownAll,
  migrateUp,
} from "../../test-utils/migrations.js";
import { withSuperadminContext, withTenantContext } from "../../src/shared/tenancy/index.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

const EXPECTED_TABLES = [
  "Amenity",
  "AuditLog",
  "Charge",
  "CommercialInquiry",
  "Consent",
  "Contact",
  "Country",
  "DailySalt",
  "DataExport",
  "Department",
  "Deployment",
  "ErrorLog",
  "Invitation",
  "Lead",
  "LeadActivity",
  "Listing",
  "ListingImpressionDay",
  "ListingStatusHistory",
  "ListingTranslation",
  "Locality",
  "LoginRateLimit",
  "MetricEvent",
  "MetricRejection",
  "MetricSummary",
  "MetricSummaryDay",
  "Neighborhood",
  "OnboardingChecklistItem",
  "OnboardingRun",
  "OutboxJob",
  "PasswordResetToken",
  "Payment",
  "Plan",
  "PlanPrice",
  "Post",
  "PostListing",
  "PostTranslation",
  "Property",
  "PropertyAmenity",
  "PropertyMedia",
  "PropertyRoom",
  "PropertyType",
  "Province",
  "RefreshToken",
  "RoomType",
  "SearchEvent",
  "SearchSummary",
  "SitePreviewSession",
  "SitePreviewUse",
  "Subscription",
  "Tenant",
  "TenantFeature",
  "TenantSite",
  "TenantSiteVersion",
  "User",
  "Visit",
];

/**
 * Tablas con columna `tenantId` y si la columna admite nulo. La suite de aislamiento
 * (`test/isolation`) exige que toda tabla con esta columna tenga RLS habilitado y forzado.
 */
const EXPECTED_TENANT_ID_TABLES: Record<string, "NOT NULL" | "NULLABLE"> = {
  AuditLog: "NULLABLE",
  Charge: "NOT NULL",
  Consent: "NOT NULL",
  Contact: "NOT NULL",
  DataExport: "NOT NULL",
  Deployment: "NOT NULL",
  ErrorLog: "NULLABLE",
  Invitation: "NOT NULL",
  Lead: "NOT NULL",
  LeadActivity: "NOT NULL",
  Listing: "NOT NULL",
  ListingImpressionDay: "NOT NULL",
  ListingStatusHistory: "NOT NULL",
  ListingTranslation: "NOT NULL",
  MetricEvent: "NOT NULL",
  MetricRejection: "NOT NULL",
  MetricSummary: "NOT NULL",
  MetricSummaryDay: "NOT NULL",
  OnboardingChecklistItem: "NOT NULL",
  OnboardingRun: "NOT NULL",
  OutboxJob: "NULLABLE",
  PasswordResetToken: "NOT NULL",
  Payment: "NOT NULL",
  Post: "NOT NULL",
  PostListing: "NOT NULL",
  PostTranslation: "NOT NULL",
  Property: "NOT NULL",
  PropertyAmenity: "NOT NULL",
  PropertyMedia: "NOT NULL",
  PropertyRoom: "NOT NULL",
  RefreshToken: "NULLABLE",
  SearchEvent: "NOT NULL",
  SearchSummary: "NOT NULL",
  SitePreviewSession: "NOT NULL",
  SitePreviewUse: "NOT NULL",
  Subscription: "NOT NULL",
  TenantFeature: "NOT NULL",
  TenantSite: "NOT NULL",
  TenantSiteVersion: "NOT NULL",
  User: "NULLABLE",
  Visit: "NOT NULL",
};

describe("esquema base · migraciones, CHECKs y modelos (Postgres real)", () => {
  let pg: TestPostgres;
  /** Cliente `migrator` (dueño de las tablas, BYPASSRLS): para probar los CHECK de la DB. */
  let client: Client;
  /** Conexion `migrator`: solo migraciones. */
  let sequelize: Sequelize;
  /** Conexion `app` (RLS activo): los modelos corren siempre dentro de un contexto de tenant. */
  let appSequelize: Sequelize;

  async function tableNames(): Promise<string[]> {
    const { rows } = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'SequelizeMeta'
         AND table_name !~ '^MetricEvent_[0-9]{8}$'
       ORDER BY table_name`,
    );
    return rows.map((row) => row.table_name);
  }

  /** Ejecuta una sentencia que debe violar una restriccion concreta (por nombre). */
  async function expectViolation(sql: string, params: unknown[], constraint: string) {
    let caught: { constraint?: string; code?: string } | undefined;
    try {
      await client.query(sql, params);
    } catch (error) {
      caught = error as { constraint?: string; code?: string };
    }
    expect(caught, `se esperaba violacion de ${constraint}`).toBeDefined();
    expect(caught?.constraint).toBe(constraint);
  }

  async function insertTenant(slug: string, extra: Record<string, unknown> = {}): Promise<string> {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO "Tenant" ("slug", "timezone") VALUES ($1, $2) RETURNING "id"`,
      [slug, extra.timezone ?? "America/Argentina/Cordoba"],
    );
    return rows[0]!.id;
  }

  async function insertUser(opts: {
    tenantId: string | null;
    role: string;
    email: string;
    totp?: string | null;
  }): Promise<string> {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO "User" ("tenantId", "role", "email", "emailNorm", "passwordHash", "totpSecretEnc", "name")
       VALUES ($1, $2, $3, lower($3), 'hash-de-prueba', $4, 'Nombre') RETURNING "id"`,
      [opts.tenantId, opts.role, opts.email, opts.totp ?? null],
    );
    return rows[0]!.id;
  }

  beforeAll(async () => {
    pg = await startPostgres({ migrate: false });
    client = await pg.connect("migrator");
    sequelize = connectSequelize(pg.migratorUri);
    appSequelize = connectSequelize(pg.appUri);
    initModels(appSequelize);
  });

  afterAll(async () => {
    await appSequelize?.close();
    await sequelize?.close();
    await client?.end();
    await pg?.stop();
  });

  describe("migraciones", () => {
    it("aplican de punta a punta sobre un Postgres limpio, en orden", async () => {
      const applied = await migrateUp(sequelize);
      expect(applied).toEqual([...MIGRATION_NAMES]);
      expect(await tableNames()).toEqual(EXPECTED_TABLES);
    });

    it("son idempotentes: correr `up` otra vez no aplica nada", async () => {
      expect(await migrateUp(sequelize)).toEqual([]);
    });
  });

  describe("catalogo de tablas con tenantId", () => {
    it("lista exactamente las tablas con columna tenantId y su nulabilidad", async () => {
      const { rows } = await client.query<{ table_name: string; is_nullable: string }>(
        `SELECT c.table_name, c.is_nullable
         FROM information_schema.columns c
         JOIN information_schema.tables t
           ON t.table_schema = c.table_schema AND t.table_name = c.table_name
         WHERE c.table_schema = 'public' AND c.column_name = 'tenantId' AND t.table_type = 'BASE TABLE'
           AND c.table_name !~ '^MetricEvent_[0-9]{8}$'
         ORDER BY c.table_name`,
      );
      const found = Object.fromEntries(
        rows.map((row) => [row.table_name, row.is_nullable === "YES" ? "NULLABLE" : "NOT NULL"]),
      );
      expect(found).toEqual(EXPECTED_TENANT_ID_TABLES);
    });

    it("las tablas globales (Tenant, LoginRateLimit) no tienen columna tenantId", async () => {
      const { rows } = await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.columns
         WHERE table_schema = 'public' AND column_name = 'tenantId'
           AND table_name IN ('Tenant', 'LoginRateLimit')`,
      );
      expect(rows).toEqual([]);
    });

    it("toda tabla de tenant tiene un indice compuesto que empieza por tenantId", async () => {
      for (const table of Object.keys(EXPECTED_TENANT_ID_TABLES)) {
        const { rows } = await client.query<{ indexname: string }>(
          `SELECT i.relname AS indexname
           FROM pg_index x
           JOIN pg_class i ON i.oid = x.indexrelid
           JOIN pg_class t ON t.oid = x.indrelid
           JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.indkey[0]
           WHERE t.relname = $1 AND a.attname = 'tenantId' AND x.indnatts > 1`,
          [table],
        );
        expect(rows.length, `${table} sin indice compuesto por tenantId`).toBeGreaterThan(0);
      }
    });

    it("OutboxJob tiene el indice parcial de la cola (status = 'pending' por nextRunAt)", async () => {
      const { rows } = await client.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'OutboxJob_pending_nextRunAt_idx'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.indexdef).toContain(`("nextRunAt")`);
      expect(rows[0]!.indexdef).toMatch(/WHERE \(\(?"?status"?\)?(::text)? = 'pending'/);
    });
  });

  describe("CHECK y UNIQUE de Tenant", () => {
    it.each(["ab", "UPPER-case", "con espacio", "guion_bajo", "a".repeat(41), ""])(
      "rechaza el slug invalido %j",
      async (slug) => {
        await expectViolation(
          `INSERT INTO "Tenant" ("slug", "timezone") VALUES ($1, 'America/Argentina/Cordoba')`,
          [slug],
          "Tenant_slug_format_check",
        );
      },
    );

    it("acepta slugs en los bordes (3 y 40 caracteres)", async () => {
      await insertTenant("abc");
      await insertTenant("a".repeat(40));
    });

    it("rechaza un slug duplicado", async () => {
      await insertTenant("slug-duplicado");
      await expectViolation(
        `INSERT INTO "Tenant" ("slug", "timezone") VALUES ('slug-duplicado', 'America/Argentina/Cordoba')`,
        [],
        "Tenant_slug_key",
      );
    });

    it.each(["Cordoba", "america/cordoba", "", "America/", "America Cordoba"])(
      "rechaza la zona horaria con forma invalida %j",
      async (timezone) => {
        await expectViolation(
          `INSERT INTO "Tenant" ("slug", "timezone") VALUES ('tz-invalida', $1)`,
          [timezone],
          "Tenant_timezone_format_check",
        );
      },
    );

    it("exige timezone (NOT NULL)", async () => {
      await expect(client.query(`INSERT INTO "Tenant" ("slug") VALUES ('sin-tz')`)).rejects.toThrow(
        /timezone/,
      );
    });

    it("rechaza un status fuera del enum y acepta todos los del enum", async () => {
      await expectViolation(
        `INSERT INTO "Tenant" ("slug", "timezone", "status") VALUES ('st-malo', 'America/Sao_Paulo', 'inventado')`,
        [],
        "Tenant_status_check",
      );
      for (const [index, status] of TENANT_STATUSES.entries()) {
        await client.query(
          `INSERT INTO "Tenant" ("slug", "timezone", "status") VALUES ($1, 'America/Sao_Paulo', $2)`,
          [`st-ok-${index}`, status],
        );
      }
    });

    it("el status por defecto es provisioning", async () => {
      const id = await insertTenant("status-default");
      const { rows } = await client.query<{ status: string }>(
        `SELECT "status" FROM "Tenant" WHERE "id" = $1`,
        [id],
      );
      expect(rows[0]?.status).toBe("provisioning");
    });
  });

  describe("CHECK y UNIQUE de User", () => {
    let tenantA: string;

    beforeAll(async () => {
      tenantA = await insertTenant("user-tenant-a");
    });

    it("acepta un superadmin sin tenant y con TOTP", async () => {
      await insertUser({
        tenantId: null,
        role: "superadmin",
        email: "root@example.com",
        totp: "enc",
      });
    });

    it("acepta usuarios de tenant (owner, admin, agent) sin TOTP", async () => {
      for (const role of ["owner", "admin", "agent"]) {
        await insertUser({ tenantId: tenantA, role, email: `${role}@example.com` });
      }
    });

    it("rechaza un superadmin con tenantId", async () => {
      await expectViolation(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","passwordHash","totpSecretEnc","name")
         VALUES ($1,'superadmin','s1@example.com','s1@example.com','h','enc','Nombre')`,
        [tenantA],
        "User_role_tenant_check",
      );
    });

    it.each(["owner", "admin", "agent"])("rechaza un %s sin tenantId", async (role) => {
      await expectViolation(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","passwordHash","name")
         VALUES (NULL,$1,'sin-tenant@example.com','sin-tenant@example.com','h','Nombre')`,
        [role],
        "User_role_tenant_check",
      );
    });

    it("rechaza un superadmin sin TOTP", async () => {
      await expectViolation(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","passwordHash","name")
         VALUES (NULL,'superadmin','s2@example.com','s2@example.com','h','Nombre')`,
        [],
        "User_superadmin_totp_check",
      );
    });

    it("rechaza un rol fuera del enum", async () => {
      await expectViolation(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","passwordHash","name")
         VALUES ($1,'root','r@example.com','r@example.com','h','Nombre')`,
        [tenantA],
        "User_role_check",
      );
    });

    it("los roles aceptados son exactamente los de @smartprop/shared", async () => {
      const { rows } = await client.query<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'User_role_check'`,
      );
      for (const role of USER_ROLES) expect(rows[0]?.def).toContain(`'${role}'`);
    });

    it("rechaza un emailNorm con mayusculas", async () => {
      await expectViolation(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","passwordHash","name")
         VALUES ($1,'agent','Mayus@Example.com','Mayus@Example.com','h','Nombre')`,
        [tenantA],
        "User_emailNorm_lowercase_check",
      );
    });

    it("rechaza un email duplicado una vez normalizado, incluso entre tenants", async () => {
      const tenantB = await insertTenant("user-tenant-b");
      await insertUser({ tenantId: tenantA, role: "agent", email: "Dup@Example.com" });
      await expectViolation(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","passwordHash","name")
         VALUES ($1,'agent','DUP@example.com','dup@example.com','h','Nombre')`,
        [tenantB],
        "User_emailNorm_key",
      );
    });

    it("rechaza un tenantId inexistente (FK)", async () => {
      await expectViolation(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","passwordHash","name")
         VALUES (gen_random_uuid(),'agent','fk@example.com','fk@example.com','h','Nombre')`,
        [],
        "User_tenantId_fkey",
      );
    });

    it("isActive es true por defecto", async () => {
      const id = await insertUser({
        tenantId: tenantA,
        role: "agent",
        email: "activo@example.com",
      });
      const { rows } = await client.query<{ isActive: boolean }>(
        `SELECT "isActive" FROM "User" WHERE "id" = $1`,
        [id],
      );
      expect(rows[0]?.isActive).toBe(true);
    });
  });

  describe("tokens de autenticacion", () => {
    let tenantA: string;
    let tenantB: string;
    let userA: string;
    let superadmin: string;

    beforeAll(async () => {
      tenantA = await insertTenant("tok-tenant-a");
      tenantB = await insertTenant("tok-tenant-b");
      userA = await insertUser({ tenantId: tenantA, role: "admin", email: "tok-a@example.com" });
      superadmin = await insertUser({
        tenantId: null,
        role: "superadmin",
        email: "tok-root@example.com",
        totp: "enc",
      });
    });

    const refresh = `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt")
                     VALUES ($1,$2,$3,gen_random_uuid(), now() + interval '30 days')`;

    it("RefreshToken: acepta usuario de tenant y superadmin (tenantId nulo)", async () => {
      await client.query(refresh, [userA, tenantA, "rt-a"]);
      await client.query(refresh, [superadmin, null, "rt-root"]);
    });

    it("RefreshToken: tokenHash unico", async () => {
      await expectViolation(refresh, [userA, tenantA, "rt-a"], "RefreshToken_tokenHash_key");
    });

    it("RefreshToken: el tenant del token debe coincidir con el del usuario", async () => {
      await expectViolation(
        refresh,
        [userA, tenantB, "rt-cruzado"],
        "RefreshToken_user_tenant_fkey",
      );
    });

    it("RefreshToken: userId inexistente (FK)", async () => {
      await expectViolation(
        refresh,
        ["00000000-0000-4000-8000-000000000000", null, "rt-huerfano"],
        "RefreshToken_userId_fkey",
      );
    });

    it("RefreshToken: la rotacion enlaza replacedBy y comparte familia", async () => {
      const family = "11111111-1111-4111-8111-111111111111";
      const first = await client.query<{ id: string }>(
        `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt")
         VALUES ($1,$2,'rt-f1',$3, now() + interval '30 days') RETURNING "id"`,
        [userA, tenantA, family],
      );
      const second = await client.query<{ id: string }>(
        `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt")
         VALUES ($1,$2,'rt-f2',$3, now() + interval '30 days') RETURNING "id"`,
        [userA, tenantA, family],
      );
      await client.query(
        `UPDATE "RefreshToken" SET "revokedAt" = now(), "replacedBy" = $2 WHERE "id" = $1`,
        [first.rows[0]!.id, second.rows[0]!.id],
      );
    });

    const invitation = `INSERT INTO "Invitation" ("tenantId","emailNorm","role","tokenHash","expiresAt","name")
                        VALUES ($1,$2,$3,$4, now() + interval '7 days', 'Invitado')`;

    it("Invitation: acepta los roles asignables y owner (lo invita el script onboard, 035) y rechaza superadmin", async () => {
      for (const [index, role] of ASSIGNABLE_ROLES.entries()) {
        await client.query(invitation, [
          tenantA,
          `inv${index}@example.com`,
          role,
          `inv-ok-${index}`,
        ]);
      }
      // `owner`: lo invita solo el script `onboard` (migracion 047); la API del panel sigue sin poder.
      await client.query(invitation, [tenantA, "inv-owner@example.com", "owner", "inv-ok-owner"]);
      for (const role of ["superadmin"]) {
        await expectViolation(
          invitation,
          [tenantA, "x@example.com", role, `inv-${role}`],
          "Invitation_role_check",
        );
      }
    });

    it("Invitation: tokenHash unico, emailNorm en minusculas, tenant obligatorio", async () => {
      await expectViolation(
        invitation,
        [tenantA, "otro@example.com", "agent", "inv-ok-0"],
        "Invitation_tokenHash_key",
      );
      await expectViolation(
        invitation,
        [tenantA, "Mayus@example.com", "agent", "inv-mayus"],
        "Invitation_emailNorm_lowercase_check",
      );
      await expect(
        client.query(invitation, [null, "n@example.com", "agent", "inv-null"]),
      ).rejects.toThrow(/tenantId/);
    });

    const reset = `INSERT INTO "PasswordResetToken" ("tenantId","userId","tokenHash","expiresAt")
                   VALUES ($1,$2,$3, now() + interval '30 minutes')`;

    it("PasswordResetToken: acepta usuario del mismo tenant", async () => {
      await client.query(reset, [tenantA, userA, "pr-a"]);
    });

    it("PasswordResetToken: tokenHash unico y tenant coherente con el usuario", async () => {
      await expectViolation(reset, [tenantA, userA, "pr-a"], "PasswordResetToken_tokenHash_key");
      await expectViolation(
        reset,
        [tenantB, userA, "pr-cruzado"],
        "PasswordResetToken_user_tenant_fkey",
      );
    });

    it("borrar el usuario elimina sus tokens (cascade)", async () => {
      const tenant = await insertTenant("tok-cascade");
      const user = await insertUser({
        tenantId: tenant,
        role: "agent",
        email: "cascade@example.com",
      });
      await client.query(refresh, [user, tenant, "rt-cascade"]);
      await client.query(reset, [tenant, user, "pr-cascade"]);
      await client.query(`DELETE FROM "User" WHERE "id" = $1`, [user]);
      const { rows } = await client.query(
        `SELECT 1 FROM "RefreshToken" WHERE "tokenHash" = 'rt-cascade'
         UNION ALL SELECT 1 FROM "PasswordResetToken" WHERE "tokenHash" = 'pr-cascade'`,
      );
      expect(rows).toHaveLength(0);
    });
  });

  describe("LoginRateLimit", () => {
    const insert = `INSERT INTO "LoginRateLimit" ("keyHash","windowStart","attempts") VALUES ($1,$2,$3)`;

    it("un solo contador por clave y ventana", async () => {
      await client.query(insert, ["hash-1", "2026-11-10T12:00:00Z", 1]);
      await client.query(insert, ["hash-1", "2026-11-10T12:15:00Z", 1]);
      await client.query(insert, ["hash-2", "2026-11-10T12:00:00Z", 1]);
      await expectViolation(
        insert,
        ["hash-1", "2026-11-10T12:00:00Z", 2],
        "LoginRateLimit_key_window_key",
      );
    });

    it("el contador no puede ser negativo", async () => {
      await expectViolation(
        insert,
        ["hash-3", "2026-11-10T12:00:00Z", -1],
        "LoginRateLimit_attempts_check",
      );
    });
  });

  describe("AuditLog", () => {
    it("acepta una accion de superadmin fuera de un tenant (tenantId nulo)", async () => {
      await client.query(
        `INSERT INTO "AuditLog" ("tenantId","userId","entity","entityId","action","after")
         VALUES (NULL, gen_random_uuid(), 'Tenant', gen_random_uuid(), 'create', '{"slug":"x"}')`,
      );
    });

    it("exige entity, entityId y action; no tiene updatedAt", async () => {
      await expect(
        client.query(
          `INSERT INTO "AuditLog" ("entity","entityId") VALUES ('Tenant', gen_random_uuid())`,
        ),
      ).rejects.toThrow(/action/);
      const { rows } = await client.query(
        `SELECT 1 FROM information_schema.columns WHERE table_name = 'AuditLog' AND column_name = 'updatedAt'`,
      );
      expect(rows).toHaveLength(0);
    });
  });

  describe("ErrorLog", () => {
    const insert = `INSERT INTO "ErrorLog" ("fingerprint","source","errorType","message")
                    VALUES ($1,$2,'TypeError','mensaje filtrado')`;

    it("acepta cada source del enum y status por defecto open", async () => {
      for (const [index, source] of ERROR_SOURCES.entries()) {
        await client.query(insert, [`fp-${index}`, source]);
      }
      const { rows } = await client.query<{ status: string; count: number }>(
        `SELECT "status","count" FROM "ErrorLog" WHERE "fingerprint" = 'fp-0'`,
      );
      expect(rows[0]).toEqual({ status: "open", count: 1 });
    });

    it("rechaza source/status fuera del enum, count < 1 y fingerprint duplicado", async () => {
      await expectViolation(insert, ["fp-x", "mobile"], "ErrorLog_source_check");
      await expectViolation(
        `UPDATE "ErrorLog" SET "status" = 'ignored' WHERE "fingerprint" = 'fp-0'`,
        [],
        "ErrorLog_status_check",
      );
      await expectViolation(
        `UPDATE "ErrorLog" SET "count" = 0 WHERE "fingerprint" = 'fp-0'`,
        [],
        "ErrorLog_count_check",
      );
      await expectViolation(insert, ["fp-0", "api"], "ErrorLog_tenantId_fingerprint_key");
      for (const status of ERROR_LOG_STATUSES) {
        await client.query(`UPDATE "ErrorLog" SET "status" = $1 WHERE "fingerprint" = 'fp-0'`, [
          status,
        ]);
      }
    });
  });

  describe("OutboxJob", () => {
    const insert = `INSERT INTO "OutboxJob" ("type","payload","idempotencyKey","status") VALUES ($1,$2::jsonb,$3,$4)`;

    it("acepta todos los type y status del enum", async () => {
      for (const [index, type] of OUTBOX_JOB_TYPES.entries()) {
        await client.query(insert, [type, '{"leadId":"abc"}', `ok-type-${index}`, "pending"]);
      }
      for (const [index, status] of OUTBOX_JOB_STATUSES.entries()) {
        await client.query(insert, ["email", "{}", `ok-status-${index}`, status]);
      }
    });

    it("rechaza type y status fuera del enum", async () => {
      await expectViolation(insert, ["sms", "{}", "bad-type", "pending"], "OutboxJob_type_check");
      await expectViolation(
        insert,
        ["email", "{}", "bad-status", "running"],
        "OutboxJob_status_check",
      );
    });

    it("rechaza una idempotencyKey duplicada", async () => {
      await client.query(insert, ["email", "{}", "lead:1:notify-tenant", "pending"]);
      await expectViolation(
        insert,
        ["email", "{}", "lead:1:notify-tenant", "pending"],
        "OutboxJob_idempotencyKey_key",
      );
    });

    it("el payload debe ser un objeto JSON", async () => {
      await expectViolation(
        insert,
        ["email", '["a"]', "payload-array", "pending"],
        "OutboxJob_payload_object_check",
      );
    });

    it("attempts no puede ser negativo y los valores por defecto son pending / 0 / ahora", async () => {
      const { rows } = await client.query<{ status: string; attempts: number; due: boolean }>(
        `INSERT INTO "OutboxJob" ("type","idempotencyKey") VALUES ('revalidate','defaults')
         RETURNING "status","attempts", ("nextRunAt" <= now()) AS due`,
      );
      expect(rows[0]).toEqual({ status: "pending", attempts: 0, due: true });
      await expectViolation(
        `UPDATE "OutboxJob" SET "attempts" = -1 WHERE "idempotencyKey" = 'defaults'`,
        [],
        "OutboxJob_attempts_check",
      );
    });

    it("el worker puede reclamar pendientes con FOR UPDATE SKIP LOCKED usando el indice parcial", async () => {
      const { rows } = await client.query<{ idempotencyKey: string }>(
        `SELECT "idempotencyKey" FROM "OutboxJob"
         WHERE "status" = 'pending' AND "nextRunAt" <= now()
         ORDER BY "nextRunAt" LIMIT 5 FOR UPDATE SKIP LOCKED`,
      );
      expect(rows.length).toBeGreaterThan(0);
    });
  });

  describe("modelos de Sequelize (rol app, dentro de un contexto de tenant)", () => {
    const tenantAttrs = (slug: string, timezone = "America/Argentina/Cordoba") => ({
      slug,
      timezone,
      domain: null,
      siteUrl: null,
      legalName: null,
      cuit: null,
      brokerLicense: null,
      revalidateSecretEnc: "enc:rev",
      siteApiKeyEnc: "enc:key",
      vercelProjectId: null,
      wave: null,
    });

    it("Tenant: el superadmin lo crea con defaults y lo lee; el tenant lee solo el suyo", async () => {
      const tenant = await withSuperadminContext(appSequelize, () =>
        TenantModel.create(tenantAttrs("modelo-tenant")),
      );
      const found = await withTenantContext(appSequelize, tenant.id, () =>
        TenantModel.findOne({ where: { id: tenant.id } }),
      );
      expect(found?.slug).toBe("modelo-tenant");
      expect(found?.status).toBe("provisioning");
      expect(found?.siteApiKeyEnc).toBe("enc:key");
      expect(found?.createdAt).toBeInstanceOf(Date);
    });

    it("el CHECK de la DB rechaza un usuario de tenant sin tenantId (el guard lo rechaza antes)", async () => {
      const tenant = await withSuperadminContext(appSequelize, () =>
        TenantModel.create(tenantAttrs("modelo-check", "America/Sao_Paulo")),
      );
      await expect(
        withTenantContext(appSequelize, tenant.id, () =>
          UserModel.create({
            tenantId: null,
            role: "agent",
            email: "malo@example.com",
            emailNorm: "malo@example.com",
            name: "Nombre",
            passwordHash: "h",
            totpSecretEnc: null,
          }),
        ),
      ).rejects.toThrow();
    });

    it("User, RefreshToken, Invitation y PasswordResetToken crean y leen", async () => {
      const tenant = await withSuperadminContext(appSequelize, () =>
        TenantModel.create(tenantAttrs("modelo-user", "America/Sao_Paulo")),
      );
      await withTenantContext(appSequelize, tenant.id, async () => {
        const where = { tenantId: tenant.id };
        const agent = await UserModel.create({
          tenantId: tenant.id,
          role: "agent",
          email: "Modelo@Example.com",
          emailNorm: "modelo@example.com",
          name: "Nombre",
          passwordHash: "h",
          totpSecretEnc: null,
        });
        expect(agent.isActive).toBe(true);

        const token = await RefreshTokenModel.create({
          userId: agent.id,
          tenantId: tenant.id,
          tokenHash: "modelo-rt",
          familyId: "22222222-2222-4222-8222-222222222222",
          expiresAt: new Date("2026-12-10T00:00:00Z"),
        });
        expect(
          (await RefreshTokenModel.findOne({ where: { ...where, id: token.id } }))?.revokedAt,
        ).toBeNull();

        const invite = await InvitationModel.create({
          tenantId: tenant.id,
          emailNorm: "nuevo@example.com",
          name: "Nombre",
          role: "agent",
          tokenHash: "modelo-inv",
          expiresAt: new Date("2026-11-17T00:00:00Z"),
        });
        expect(
          (await InvitationModel.findOne({ where: { ...where, id: invite.id } }))?.acceptedAt,
        ).toBeNull();

        const reset = await PasswordResetTokenModel.create({
          tenantId: tenant.id,
          userId: agent.id,
          tokenHash: "modelo-pr",
          expiresAt: new Date("2026-11-10T12:30:00Z"),
        });
        expect(
          (await PasswordResetTokenModel.findOne({ where: { ...where, id: reset.id } }))?.usedAt,
        ).toBeNull();
      });
    });

    it("LoginRateLimit (global), AuditLog, ErrorLog y OutboxJob insertan y leen", async () => {
      const limit = await LoginRateLimitModel.create({
        keyHash: "modelo-key",
        windowStart: new Date("2026-11-10T12:00:00Z"),
      });
      expect((await LoginRateLimitModel.findByPk(limit.id))?.attempts).toBe(0);

      const tenant = await withSuperadminContext(appSequelize, () =>
        TenantModel.create(tenantAttrs("modelo-logs")),
      );
      await withTenantContext(appSequelize, tenant.id, async () => {
        const where = { tenantId: tenant.id };
        const audit = await AuditLogModel.create({
          tenantId: tenant.id,
          userId: null,
          entity: "Tenant",
          entityId: "33333333-3333-4333-8333-333333333333",
          action: "create",
          after: { slug: "x" },
        });
        const foundAudit = await AuditLogModel.findOne({ where: { ...where, id: audit.id } });
        expect(foundAudit?.after).toEqual({ slug: "x" });

        const error = await ErrorLogModel.create({
          fingerprint: "modelo-fp",
          source: "api",
          errorType: "Error",
          message: "mensaje filtrado",
          stack: null,
          route: "/x",
          method: "GET",
          tenantId: tenant.id,
          userId: null,
          browser: null,
          release: null,
        });
        const foundError = await ErrorLogModel.findOne({ where: { ...where, id: error.id } });
        expect(foundError?.count).toBe(1);
        expect(foundError?.status).toBe("open");

        const job = await OutboxJobModel.create({
          tenantId: tenant.id,
          type: "admin_alert",
          idempotencyKey: "modelo-job",
          payload: { errorLogId: error.id },
        });
        const foundJob = await OutboxJobModel.findOne({ where: { ...where, id: job.id } });
        expect(foundJob?.status).toBe("pending");
        expect(foundJob?.payload).toEqual({ errorLogId: error.id });
      });
    });
  });

  describe("reversibilidad", () => {
    it("`down` deshace todas las migraciones y deja la base sin tablas del esquema", async () => {
      const reverted = await migrateDownAll(sequelize);
      expect(reverted).toEqual([...MIGRATION_NAMES].reverse());
      expect(await tableNames()).toEqual([]);
    });

    it("se puede volver a aplicar despues de deshacer", async () => {
      await migrateUp(sequelize);
      expect(await tableNames()).toEqual(EXPECTED_TABLES);
    });
  });
});
