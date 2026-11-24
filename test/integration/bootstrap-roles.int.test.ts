import { pbkdf2Sync } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMigrator } from "../../src/db/migrator.js";
import {
  bootstrapRoles,
  DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  installRequiredExtensions,
  scramSha256Verifier,
} from "../../src/db/roles.js";
import { expectSqlState } from "../../test-utils/db-context.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

function uriWithDatabase(uri: string, database: string): string {
  const url = new URL(uri);
  url.pathname = `/${database}`;
  return url.toString();
}

describe("bootstrap de roles · SCRAM, timeouts y base endurecida (Postgres real)", () => {
  let pg: TestPostgres;
  let admin: Client;

  async function roleSettings(role: string): Promise<string[]> {
    const { rows } = await admin.query<{ setconfig: string[] }>(
      `SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
       WHERE r.rolname = $1 AND s.setdatabase = 0`,
      [role],
    );
    return rows[0]?.setconfig ?? [];
  }

  beforeAll(async () => {
    pg = await startPostgres();
    admin = await pg.connect("superuser");
  });

  afterAll(async () => {
    await admin?.end();
    await pg?.stop();
  });

  describe("M5 · verificador SCRAM-SHA-256 del lado del cliente", () => {
    it("los tres roles se guardan con verificador SCRAM y la clave en claro no esta en el catalogo", async () => {
      const { rows } = await admin.query<{ rolname: string; rolpassword: string }>(
        `SELECT rolname, rolpassword FROM pg_authid WHERE rolname IN ('app','migrator','readonly')`,
      );
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.rolpassword, row.rolname).toMatch(/^SCRAM-SHA-256\$4096:[^$]+\$[^:]+:.+$/);
        const plain = pg.rolePasswords[row.rolname as keyof typeof pg.rolePasswords];
        expect(row.rolpassword).not.toContain(plain);
      }
    });

    it("el login con la contrasena sigue funcionando para cada rol y una incorrecta falla", async () => {
      for (const role of ["app", "migrator", "readonly"] as const) {
        const client = await pg.connect(role);
        try {
          const { rows } = await client.query<{ current_user: string }>("SELECT current_user");
          expect(rows[0]?.current_user).toBe(role);
        } finally {
          await client.end();
        }
      }
      const url = new URL(pg.appUri);
      url.password = `${pg.rolePasswords.app}x`;
      const wrong = new Client({ connectionString: url.toString() });
      await expect(wrong.connect()).rejects.toMatchObject({ code: "28P01" });
      await wrong.end().catch(() => undefined);
    });

    it("el verificador calculado coincide con el que genera Postgres con la misma sal", async () => {
      await admin.query(`SET password_encryption = 'scram-sha-256'`);
      await admin.query(`CREATE ROLE scram_probe PASSWORD 'probe-password-12345'`);
      try {
        const { rows } = await admin.query<{ rolpassword: string }>(
          `SELECT rolpassword FROM pg_authid WHERE rolname = 'scram_probe'`,
        );
        const match = /^SCRAM-SHA-256\$(\d+):([^$]+)\$/.exec(rows[0]!.rolpassword);
        expect(match).not.toBeNull();
        const salt = Buffer.from(match![2]!, "base64");
        const mine = scramSha256Verifier("probe-password-12345", salt, Number(match![1]));
        expect(mine).toBe(rows[0]!.rolpassword);
      } finally {
        await admin.query(`DROP ROLE scram_probe`);
      }
    });

    it("scramSha256Verifier es determinista con la misma sal y distinto con otra", () => {
      const salt = Buffer.alloc(16, 7);
      expect(scramSha256Verifier("una-clave-larga-123", salt)).toBe(
        scramSha256Verifier("una-clave-larga-123", salt),
      );
      expect(scramSha256Verifier("una-clave-larga-123", salt)).not.toBe(
        scramSha256Verifier("una-clave-larga-124", salt),
      );
      // Referencia independiente: PBKDF2 con 4096 iteraciones.
      expect(pbkdf2Sync("una-clave-larga-123", salt, 4096, 32, "sha256")).toHaveLength(32);
      expect(scramSha256Verifier("una-clave-larga-123", salt)).toMatch(/^SCRAM-SHA-256\$4096:/);
    });

    it("ninguna sentencia del bootstrap lleva la clave en claro y repetirlo es idempotente", async () => {
      const sent: string[] = [];
      const spy = new Proxy(admin, {
        get(target, property) {
          if (property === "query") {
            return (...args: unknown[]) => {
              sent.push(String(typeof args[0] === "string" ? args[0] : JSON.stringify(args[0])));
              return (target.query as (...a: unknown[]) => unknown)(...args);
            };
          }
          const value = Reflect.get(target, property) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as Client;
      await bootstrapRoles(spy, pg.rolePasswords);
      expect(sent.some((sql) => /CREATE ROLE|ALTER ROLE/.test(sql))).toBe(true);
      for (const plain of Object.values(pg.rolePasswords)) {
        expect(sent.join("\n")).not.toContain(plain);
      }
      const app = await pg.connect("app");
      await app.end();
    });

    it("rechaza claves cortas o no ASCII", async () => {
      await expect(bootstrapRoles(admin, { ...pg.rolePasswords, app: "corta" })).rejects.toThrow(
        /demasiado corta/,
      );
      await expect(
        bootstrapRoles(admin, { ...pg.rolePasswords, app: "clave-con-enie-nñ-12345" }),
      ).rejects.toThrow(/ASCII/);
    });
  });

  describe("M4 · timeouts del rol app", () => {
    it("pg_db_role_setting guarda idle_in_transaction_session_timeout y statement_timeout para app", async () => {
      const settings = await roleSettings("app");
      expect(settings).toContain(
        `idle_in_transaction_session_timeout=${DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS}`,
      );
      expect(settings).toContain(`statement_timeout=${DEFAULT_STATEMENT_TIMEOUT_MS}`);
      expect(await roleSettings("migrator")).toEqual([]);
    });

    it("una sesion de app los hereda; la de migrator no", async () => {
      const app = await pg.connect("app");
      const migrator = await pg.connect("migrator");
      try {
        const read = async (client: Client, name: string) =>
          (await client.query<{ v: string }>(`SELECT current_setting($1) AS v`, [name])).rows[0]!.v;
        expect(await read(app, "statement_timeout")).toBe("15s");
        expect(await read(app, "idle_in_transaction_session_timeout")).toBe("30s");
        expect(await read(migrator, "statement_timeout")).toBe("0");
        // El limite se aplica: una consulta lenta se corta.
        await expectSqlState(app.query(`SET statement_timeout = 100; SELECT pg_sleep(1)`), "57014");
      } finally {
        await app.end();
        await migrator.end();
      }
    });

    it("son configurables y rechazan valores invalidos", async () => {
      await bootstrapRoles(admin, pg.rolePasswords, {
        idleInTransactionTimeoutMs: 45_000,
        statementTimeoutMs: 20_000,
      });
      let settings = await roleSettings("app");
      expect(settings).toContain("idle_in_transaction_session_timeout=45000");
      expect(settings).toContain("statement_timeout=20000");
      for (const bad of [
        { statementTimeoutMs: 0 },
        { idleInTransactionTimeoutMs: -1 },
        { statementTimeoutMs: 1.5 },
      ]) {
        await expect(bootstrapRoles(admin, pg.rolePasswords, bad)).rejects.toThrow(/timeouts/);
      }
      await bootstrapRoles(admin, pg.rolePasswords);
      settings = await roleSettings("app");
      expect(settings).toContain("statement_timeout=15000");
    });
  });

  describe("L3 · la migracion 007 exige una base endurecida", () => {
    async function withFreshDatabase(
      name: string,
      prepare: (db: Client) => Promise<void>,
      fn: (migratorUri: string) => Promise<void>,
    ): Promise<void> {
      await admin.query(`CREATE DATABASE "${name}"`);
      const db = new Client({ connectionString: uriWithDatabase(pg.connectionUri, name) });
      await db.connect();
      try {
        await prepare(db);
        await fn(uriWithDatabase(pg.migratorUri, name));
      } finally {
        await db.end();
        await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
      }
    }

    async function migrateAs(uri: string): Promise<void> {
      const sequelize = connectSequelize(uri);
      try {
        await createMigrator(sequelize).up();
      } finally {
        await sequelize.close();
      }
    }

    it("falla si PUBLIC conserva CONNECT en la base (base sin endurecer)", async () => {
      await withFreshDatabase(
        "l3_sin_endurecer",
        async (db) => {
          await db.query(`GRANT CONNECT ON DATABASE l3_sin_endurecer TO migrator`);
          await db.query(`GRANT USAGE, CREATE ON SCHEMA public TO migrator`);
        },
        async (uri) => {
          await expect(migrateAs(uri)).rejects.toThrow(/PUBLIC tiene CONNECT\/CREATE\/TEMPORARY/);
        },
      );
    });

    it("falla si PUBLIC tiene CREATE en el esquema public", async () => {
      await withFreshDatabase(
        "l3_create_public",
        async (db) => {
          await db.query(`REVOKE ALL ON DATABASE l3_create_public FROM PUBLIC`);
          await db.query(`GRANT CONNECT ON DATABASE l3_create_public TO migrator`);
          await db.query(`GRANT USAGE, CREATE ON SCHEMA public TO migrator`);
          await db.query(`GRANT CREATE ON SCHEMA public TO PUBLIC`);
        },
        async (uri) => {
          await expect(migrateAs(uri)).rejects.toThrow(/PUBLIC tiene CREATE en el esquema public/);
        },
      );
    });

    it("falla si PUBLIC tiene CREATE en la base", async () => {
      await withFreshDatabase(
        "l3_create_db",
        async (db) => {
          await bootstrapRoles(db, pg.rolePasswords);
          await db.query(`GRANT CREATE ON DATABASE l3_create_db TO PUBLIC`);
        },
        async (uri) => {
          await expect(migrateAs(uri)).rejects.toThrow(/PUBLIC tiene CONNECT\/CREATE\/TEMPORARY/);
        },
      );
    });

    it("sin las extensiones unaccent y pg_trgm, la 013 falla con un mensaje claro", async () => {
      await withFreshDatabase(
        "l3_sin_extensiones",
        async (db) => {
          await bootstrapRoles(db, pg.rolePasswords);
        },
        async (uri) => {
          await expect(migrateAs(uri)).rejects.toThrow(/013-catalog/);
          const sequelize = connectSequelize(uri);
          try {
            const [rows] = await sequelize.query(`SELECT name FROM "SequelizeMeta" ORDER BY name`);
            // 001 a 011 quedaron aplicadas; la 013 no dejo nada a medias.
            expect((rows as { name: string }[]).some((row) => row.name.startsWith("013"))).toBe(
              false,
            );
          } finally {
            await sequelize.close();
          }
        },
      );
    });

    it("installRequiredExtensions instala unaccent y pg_trgm, es idempotente y deja pasar la 013", async () => {
      await withFreshDatabase(
        "l3_extensiones_bootstrap",
        async (db) => {
          await bootstrapRoles(db, pg.rolePasswords);
          await installRequiredExtensions(db);
          await installRequiredExtensions(db);
          const { rows } = await db.query<{ extname: string }>(
            `SELECT extname FROM pg_extension WHERE extname IN ('unaccent', 'pg_trgm') ORDER BY 1`,
          );
          expect(rows.map((row) => row.extname)).toEqual(["pg_trgm", "unaccent"]);
        },
        async (uri) => {
          await expect(migrateAs(uri)).resolves.toBeUndefined();
        },
      );
    });

    it("con la base endurecida por bootstrapRoles, las migraciones pasan", async () => {
      await withFreshDatabase(
        "l3_endurecida",
        async (db) => {
          await bootstrapRoles(db, pg.rolePasswords);
          // La 013 exige las extensiones de busqueda, que instala un superusuario (como infra/postgres/init).
          await db.query(
            `CREATE EXTENSION IF NOT EXISTS unaccent; CREATE EXTENSION IF NOT EXISTS pg_trgm;`,
          );
        },
        async (uri) => {
          await expect(migrateAs(uri)).resolves.toBeUndefined();
        },
      );
    });
  });
});
