import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLookups } from "../../src/db/lookups/index.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

/** Lista cerrada de la D20 ampliada: agregar una exige decision nueva y revision de seguridad. */
const EXPECTED_FUNCTIONS = [
  "auth_lookup_invitation",
  "auth_lookup_password_reset",
  "auth_lookup_refresh_token",
  "auth_lookup_user_by_email",
  "site_lookup_key",
];

const HOSTILE_KEYS = [
  "",
  "%",
  "_",
  "%%",
  "a%",
  "owner-a%",
  "' OR '1'='1",
  "owner-a@example.com%",
  "  ",
];

describe("aislamiento · funciones SECURITY DEFINER (SEC-13 y SEC-14)", () => {
  let pg: TestPostgres;
  let app: Client;
  let migrator: Client;
  let appSequelize: Sequelize;
  let seed: SeedResult;
  let lookups: ReturnType<typeof createLookups>;

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    appSequelize = connectSequelize(pg.appUri);
    lookups = createLookups(appSequelize);
    seed = await seedTwoTenants(migrator);
  });

  afterAll(async () => {
    await appSequelize?.close();
    await app?.end();
    await migrator?.end();
    await pg?.stop();
  });

  describe("SEC-13 · catalogo", () => {
    it("las unicas funciones SECURITY DEFINER son exactamente las cinco de la D20 ampliada", async () => {
      const { rows } = await migrator.query<{ proname: string }>(
        `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         ORDER BY p.proname`,
      );
      expect(rows.map((row) => row.proname)).toEqual(EXPECTED_FUNCTIONS);
    });

    it("ninguna funcion del esquema public es ejecutable por PUBLIC", async () => {
      const { rows } = await migrator.query<{ proname: string }>(
        `SELECT p.proname
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.prosecdef
           AND EXISTS (
             SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
             WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')`,
      );
      expect(rows).toEqual([]);
    });

    it("dueño migrator, search_path fijo, solo lectura (STABLE) y EXECUTE solo para app", async () => {
      const { rows } = await migrator.query<{
        proname: string;
        owner: string;
        proconfig: string[] | null;
        provolatile: string;
        app_exec: boolean;
        readonly_exec: boolean;
        nargs: number;
      }>(
        `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.proconfig, p.provolatile,
                has_function_privilege('app', p.oid, 'EXECUTE') AS app_exec,
                has_function_privilege('readonly', p.oid, 'EXECUTE') AS readonly_exec,
                p.pronargs AS nargs
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname = 'public' ORDER BY p.proname`,
      );
      expect(rows).toHaveLength(5);
      for (const fn of rows) {
        expect(fn.owner, fn.proname).toBe("migrator");
        expect(fn.proconfig, fn.proname).toEqual(["search_path=pg_catalog, pg_temp"]);
        expect(fn.provolatile, fn.proname).toBe("s");
        expect(fn.app_exec, fn.proname).toBe(true);
        expect(fn.readonly_exec, fn.proname).toBe(false);
        expect(fn.nargs, fn.proname).toBe(1);
      }
    });

    it("un rol sin permiso (readonly) no puede ejecutarlas", async () => {
      const readonly = await pg.connect("readonly");
      try {
        await expectSqlState(
          readonly.query(`SELECT * FROM auth_lookup_user_by_email('owner-a@example.com')`),
          "42501",
        );
        await expectSqlState(
          readonly.query(`SELECT * FROM site_lookup_key($1)`, [seed.a.id]),
          "42501",
        );
      } finally {
        await readonly.end();
      }
    });

    it("con clave inexistente, comodin, vacia o nula devuelven 0 filas; nunca mas de 1", async () => {
      const textFunctions = [
        "auth_lookup_user_by_email",
        "auth_lookup_refresh_token",
        "auth_lookup_invitation",
        "auth_lookup_password_reset",
      ];
      for (const fn of textFunctions) {
        for (const key of [...HOSTILE_KEYS, "no-existe", null]) {
          const { rows } = await app.query(`SELECT * FROM ${fn}($1::text)`, [key]);
          expect(rows, `${fn}(${JSON.stringify(key)})`).toHaveLength(0);
        }
      }
      for (const key of ["00000000-0000-4000-8000-000000000000", null]) {
        const { rows } = await app.query(`SELECT * FROM site_lookup_key($1::uuid)`, [key]);
        expect(rows, `site_lookup_key(${key})`).toHaveLength(0);
      }
      // Un comodin nunca es un uuid valido: Postgres lo rechaza, no devuelve filas.
      for (const key of ["%", ""]) {
        await expectSqlState(
          app.query(`SELECT * FROM site_lookup_key($1::text::uuid)`, [key]),
          "22P02",
        );
      }
    });

    it("la clave exacta devuelve exactamente 1 fila, aun con otras parecidas en la tabla", async () => {
      // owner-a@example.com y owner-a2@example.com comparten prefijo: solo la exacta responde.
      const { rows } = await app.query(`SELECT * FROM auth_lookup_user_by_email($1)`, [
        seed.a.ownerEmail,
      ]);
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(seed.a.ownerId);
    });

    it("el search_path del llamador no altera el resultado", async () => {
      await inContext(app, null, async (c) => {
        await c.query("SET LOCAL search_path = pg_temp");
        const { rows } = await c.query(`SELECT * FROM public.auth_lookup_user_by_email($1)`, [
          seed.a.ownerEmail,
        ]);
        expect(rows).toHaveLength(1);
      });
    });

    it("funcionan sin contexto de tenant y aun asi la tabla sigue cerrada para app", async () => {
      expect(await countRows(app, "User")).toBe(0);
      const { rows } = await app.query(`SELECT * FROM auth_lookup_user_by_email($1)`, [
        seed.b.ownerEmail,
      ]);
      expect(rows).toHaveLength(1);
      expect(await countRows(app, "User")).toBe(0);
    });

    it("las funciones no escriben: son STABLE y una llamada no cambia ninguna tabla", async () => {
      const before = await countRows(migrator, "RefreshToken");
      await app.query(`SELECT * FROM auth_lookup_refresh_token($1)`, [seed.a.refreshTokenHash]);
      expect(await countRows(migrator, "RefreshToken")).toBe(before);
      const { rows } = await migrator.query<{ revokedAt: Date | null }>(
        `SELECT "revokedAt" FROM "RefreshToken" WHERE "id" = $1`,
        [seed.a.refreshTokenId],
      );
      expect(rows[0]?.revokedAt).toBeNull();
    });
  });

  describe("cada funcion devuelve solo la fila y las columnas de la decision", () => {
    it("auth_lookup_user_by_email: id, tenantId, rol, hash y requiere 2FA (solo usuarios activos)", async () => {
      const found = await lookups.userByEmail(seed.a.ownerEmail);
      expect(found).toEqual({
        id: seed.a.ownerId,
        tenantId: seed.a.id,
        role: "owner",
        passwordHash: "hash-de-prueba-a",
        requiresTotp: false,
      });
      const root = await lookups.userByEmail(seed.superadminEmail);
      expect(root).toMatchObject({ tenantId: null, role: "superadmin", requiresTotp: true });
      expect(await lookups.userByEmail("nadie@example.com")).toBeNull();

      await migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        seed.a.agentId,
      ]);
      expect(await lookups.userByEmail(seed.a.agentEmail)).toBeNull();
      await migrator.query(`UPDATE "User" SET "isActive" = true WHERE "id" = $1`, [seed.a.agentId]);
    });

    it("auth_lookup_user_by_email: columnas exactas", async () => {
      const { rows } = await app.query(`SELECT * FROM auth_lookup_user_by_email($1)`, [
        seed.a.ownerEmail,
      ]);
      expect(Object.keys(rows[0]).sort()).toEqual(
        ["id", "password_hash", "requires_totp", "role", "tenant_id"].sort(),
      );
    });

    it("auth_lookup_refresh_token: id, usuario, tenant, vencimiento y revocado (incluye el de un superadmin)", async () => {
      const a = await lookups.refreshToken(seed.a.refreshTokenHash);
      expect(a).toMatchObject({
        id: seed.a.refreshTokenId,
        userId: seed.a.ownerId,
        tenantId: seed.a.id,
        revokedAt: null,
      });
      expect(a?.expiresAt).toBeInstanceOf(Date);
      expect(await lookups.refreshToken(seed.superadminRefreshHash)).toMatchObject({
        userId: seed.superadminId,
        tenantId: null,
      });
      expect(await lookups.refreshToken("rt-hash-inexistente")).toBeNull();
      const { rows } = await app.query(`SELECT * FROM auth_lookup_refresh_token($1)`, [
        seed.a.refreshTokenHash,
      ]);
      expect(Object.keys(rows[0]).sort()).toEqual(
        ["expires_at", "id", "revoked_at", "tenant_id", "user_id"].sort(),
      );
    });

    it("auth_lookup_invitation: invitacion, tenant, email, rol, vencimiento y uso", async () => {
      const a = await lookups.invitation(seed.a.invitationHash);
      expect(a).toMatchObject({
        id: seed.a.invitationId,
        tenantId: seed.a.id,
        emailNorm: "invitado-a@example.com",
        role: "agent",
        acceptedAt: null,
      });
      expect(await lookups.invitation("inv-inexistente")).toBeNull();
      const { rows } = await app.query(`SELECT * FROM auth_lookup_invitation($1)`, [
        seed.a.invitationHash,
      ]);
      expect(Object.keys(rows[0]).sort()).toEqual(
        ["accepted_at", "email_norm", "expires_at", "id", "role", "tenant_id"].sort(),
      );
    });

    it("auth_lookup_password_reset: token, usuario, tenant, vencimiento y uso", async () => {
      const a = await lookups.passwordReset(seed.a.resetHash);
      expect(a).toMatchObject({
        id: seed.a.resetId,
        userId: seed.a.ownerId,
        tenantId: seed.a.id,
        usedAt: null,
      });
      expect(await lookups.passwordReset("reset-inexistente")).toBeNull();
      const { rows } = await app.query(`SELECT * FROM auth_lookup_password_reset($1)`, [
        seed.a.resetHash,
      ]);
      expect(Object.keys(rows[0]).sort()).toEqual(
        ["expires_at", "id", "tenant_id", "used_at", "user_id"].sort(),
      );
    });

    it("site_lookup_key: clave cifrada y estado del tenant, por id exacto", async () => {
      expect(await lookups.siteKey(seed.a.id)).toEqual({
        siteApiKeyEnc: seed.a.siteKey,
        status: "active",
      });
      expect(await lookups.siteKey(seed.b.id)).toEqual({
        siteApiKeyEnc: seed.b.siteKey,
        status: "active",
      });
      expect(await lookups.siteKey("00000000-0000-4000-8000-000000000000")).toBeNull();
      // Entradas que no son uuid ni llegan a la base.
      expect(await lookups.siteKey("%")).toBeNull();
      expect(await lookups.siteKey("")).toBeNull();
      const { rows } = await app.query(`SELECT * FROM site_lookup_key($1)`, [seed.a.id]);
      expect(Object.keys(rows[0]).sort()).toEqual(["site_api_key_enc", "status"]);
    });

    it("los wrappers devuelven null ante claves vacias, hostiles o demasiado largas", async () => {
      for (const key of HOSTILE_KEYS) {
        expect(await lookups.userByEmail(key), key).toBeNull();
        expect(await lookups.refreshToken(key), key).toBeNull();
        expect(await lookups.invitation(key), key).toBeNull();
        expect(await lookups.passwordReset(key), key).toBeNull();
      }
      expect(await lookups.userByEmail("a".repeat(5000))).toBeNull();
    });
  });

  describe("SEC-14 · un token del tenant A no da acceso a B", () => {
    it("cada token resuelve al tenant que lo emitio, nunca a otro", async () => {
      expect((await lookups.refreshToken(seed.a.refreshTokenHash))?.tenantId).toBe(seed.a.id);
      expect((await lookups.refreshToken(seed.b.refreshTokenHash))?.tenantId).toBe(seed.b.id);
      expect((await lookups.invitation(seed.a.invitationHash))?.tenantId).toBe(seed.a.id);
      expect((await lookups.invitation(seed.b.invitationHash))?.tenantId).toBe(seed.b.id);
      expect((await lookups.passwordReset(seed.a.resetHash))?.tenantId).toBe(seed.a.id);
      expect((await lookups.passwordReset(seed.b.resetHash))?.tenantId).toBe(seed.b.id);
    });

    it("tras la busqueda, con el tenant resuelto de A no se lee ni se modifica nada de B", async () => {
      const token = await lookups.refreshToken(seed.a.refreshTokenHash);
      expect(token?.tenantId).toBe(seed.a.id);
      await withTenantContext(appSequelize, token!.tenantId!, async ({ transaction }) => {
        const read = (sql: string, id: string) =>
          appSequelize.query(sql, { bind: [id], transaction });
        // Lectura de los tokens de B por id: invisibles.
        for (const [table, id] of [
          ["RefreshToken", seed.b.refreshTokenId],
          ["Invitation", seed.b.invitationId],
          ["PasswordResetToken", seed.b.resetId],
          ["User", seed.b.ownerId],
        ] as const) {
          const [rows] = await read(`SELECT 1 FROM "${table}" WHERE "id" = $1`, id);
          expect(rows, table).toHaveLength(0);
        }
        // Escritura sobre los de B: 0 filas afectadas.
        for (const sql of [
          `UPDATE "RefreshToken" SET "revokedAt" = now() WHERE "id" = $1`,
          `UPDATE "Invitation" SET "acceptedAt" = now() WHERE "id" = $1`,
          `UPDATE "PasswordResetToken" SET "usedAt" = now() WHERE "id" = $1`,
        ]) {
          const id = sql.includes("RefreshToken")
            ? seed.b.refreshTokenId
            : sql.includes("Invitation")
              ? seed.b.invitationId
              : seed.b.resetId;
          const [, meta] = (await read(sql, id)) as [unknown, { rowCount: number }];
          expect(meta.rowCount, sql).toBe(0);
        }
      });
      const { rows } = await migrator.query(
        `SELECT 1 FROM "RefreshToken" WHERE "id" = $1 AND "revokedAt" IS NOT NULL
         UNION ALL SELECT 1 FROM "Invitation" WHERE "id" = $2 AND "acceptedAt" IS NOT NULL
         UNION ALL SELECT 1 FROM "PasswordResetToken" WHERE "id" = $3 AND "usedAt" IS NOT NULL`,
        [seed.b.refreshTokenId, seed.b.invitationId, seed.b.resetId],
      );
      expect(rows).toHaveLength(0);
    });

    it("las funciones no se pueden usar para enumerar: sin SELECT sobre las tablas de usuarios", async () => {
      expect(await countRows(app, "User")).toBe(0);
      expect(await countRows(app, "RefreshToken")).toBe(0);
      expect(await countRows(app, "Invitation")).toBe(0);
      expect(await countRows(app, "PasswordResetToken")).toBe(0);
    });
  });
});
