import { describe, expect, it } from "vitest";
import {
  EnvError,
  isLoopbackDatabaseUrl,
  loadBootstrapEnv,
  loadEnv,
  loadMigratorEnv,
  requireSecurityEnv,
} from "./env.js";

const dbUrl = "postgresql://usuario:clave@localhost:5434/smartprop_test";
const valid = { NODE_ENV: "development", PORT: "3001", DATABASE_URL: dbUrl };

describe("loadEnv", () => {
  it("parsea un entorno valido y aplica defaults", () => {
    const env = loadEnv(valid);
    expect(env).toEqual({
      NODE_ENV: "development",
      PORT: 3001,
      DATABASE_URL: dbUrl,
      LOG_LEVEL: "info",
      CORS_ORIGINS: [],
      LOGIN_RATE_LIMIT_MAX: 10,
      LOGIN_RATE_LIMIT_WINDOW_MS: 900_000,
      ERROR_ALERT_INTERVAL_MS: 3_600_000,
      TRUST_PROXY_HOPS: 0,
      JWT_ACCESS_TTL_SECONDS: 900,
      JWT_ISSUER: "smartprop-api",
      SITE_SIGNATURE_TOLERANCE_SECONDS: 60,
      REFRESH_TTL_DAYS: 30,
      INVITATION_TTL_DAYS: 7,
    });
  });

  it("produccion: TRUST_PROXY_HOPS es obligatoria y explicita (0 incluido, vacio no)", () => {
    const prod = {
      ...valid,
      NODE_ENV: "production",
      RATE_LIMIT_HASH_SALT: "x".repeat(16),
      JWT_ACCESS_SECRET: "j".repeat(32),
      DATA_ENCRYPTION_KEY: "clave",
    };
    expect(() => loadEnv(prod)).toThrow(/TRUST_PROXY_HOPS.*obligatoria en produccion/);
    expect(() => loadEnv({ ...prod, TRUST_PROXY_HOPS: "" })).toThrow(/TRUST_PROXY_HOPS/);
    expect(() => loadEnv({ ...prod, TRUST_PROXY_HOPS: "  " })).toThrow(/TRUST_PROXY_HOPS/);
    expect(loadEnv({ ...prod, TRUST_PROXY_HOPS: "0" }).TRUST_PROXY_HOPS).toBe(0);
    expect(loadEnv({ ...prod, TRUST_PROXY_HOPS: "2" }).TRUST_PROXY_HOPS).toBe(2);
    // Fuera de produccion sigue siendo opcional (default 0).
    expect(loadEnv(valid).TRUST_PROXY_HOPS).toBe(0);
  });

  it("TRUST_PROXY_HOPS es un numero exacto de saltos: rechaza true, negativos y valores enormes", () => {
    expect(loadEnv({ ...valid, TRUST_PROXY_HOPS: "2" }).TRUST_PROXY_HOPS).toBe(2);
    for (const bad of ["true", "-1", "11", "1.5", "abc"]) {
      expect(() => loadEnv({ ...valid, TRUST_PROXY_HOPS: bad })).toThrow(/TRUST_PROXY_HOPS/);
    }
  });

  it("secretos de JWT y cifrado: validados; obligatorios en produccion", () => {
    const base = {
      ...valid,
      RATE_LIMIT_HASH_SALT: "sal-de-prueba-0123456789",
      TRUST_PROXY_HOPS: "1",
    };
    expect(() => loadEnv({ ...valid, JWT_ACCESS_SECRET: "corto" })).toThrow(/JWT_ACCESS_SECRET/);
    expect(() => loadEnv({ ...valid, JWT_ACCESS_TTL_SECONDS: "901" })).toThrow(
      /JWT_ACCESS_TTL_SECONDS/,
    );
    expect(() => loadEnv({ ...base, NODE_ENV: "production" })).toThrow(/JWT_ACCESS_SECRET/);
    expect(() =>
      loadEnv({ ...base, NODE_ENV: "production", JWT_ACCESS_SECRET: "x".repeat(32) }),
    ).toThrow(/DATA_ENCRYPTION_KEY/);
  });

  describe("secretos efimeros (solo pruebas)", () => {
    const ephemeral = { ...valid, NODE_ENV: "test", ALLOW_EPHEMERAL_SECRETS: "1" };

    it("con NODE_ENV=test + ALLOW_EPHEMERAL_SECRETS=1 + base de loopback genera secretos validos", () => {
      const first = requireSecurityEnv(loadEnv(ephemeral));
      const second = requireSecurityEnv(loadEnv(ephemeral));
      expect(first.jwtAccessSecrets[0]!.length).toBeGreaterThanOrEqual(32);
      expect(Buffer.from(first.encryptionKeys[0]!, "base64")).toHaveLength(32);
      expect(first.jwtAccessSecrets).not.toEqual(second.jwtAccessSecrets);
    });

    it("NODE_ENV=test solo NO alcanza: hace falta la variable explicita", () => {
      expect(() => requireSecurityEnv(loadEnv({ ...valid, NODE_ENV: "test" }))).toThrow(
        /JWT_ACCESS_SECRET/,
      );
      expect(() =>
        requireSecurityEnv(loadEnv({ ...ephemeral, ALLOW_EPHEMERAL_SECRETS: "0" })),
      ).toThrow(/JWT_ACCESS_SECRET/);
      expect(() => loadEnv({ ...ephemeral, ALLOW_EPHEMERAL_SECRETS: "si" })).toThrow(
        /ALLOW_EPHEMERAL_SECRETS/,
      );
    });

    it("la variable sola tampoco alcanza fuera de NODE_ENV=test", () => {
      for (const nodeEnv of ["development", "production"]) {
        const env = loadEnv({
          ...ephemeral,
          NODE_ENV: nodeEnv,
          TRUST_PROXY_HOPS: "1",
          RATE_LIMIT_HASH_SALT: "x".repeat(16),
          JWT_ACCESS_SECRET: nodeEnv === "production" ? "j".repeat(32) : undefined,
          DATA_ENCRYPTION_KEY: nodeEnv === "production" ? "clave" : undefined,
        });
        if (nodeEnv === "development") {
          expect(() => requireSecurityEnv(env)).toThrow(/JWT_ACCESS_SECRET/);
        } else {
          // Con secretos reales explicitos se usan esos, nunca efimeros.
          expect(requireSecurityEnv(env).jwtAccessSecrets).toEqual(["j".repeat(32)]);
        }
      }
    });

    it("se niega si la base no es de loopback", () => {
      for (const host of ["db.railway.internal", "10.0.0.5", "203.0.113.7", "example.com"]) {
        const url = `postgresql://u:p@${host}:5432/x`;
        expect(
          () => requireSecurityEnv(loadEnv({ ...ephemeral, DATABASE_URL: url })),
          host,
        ).toThrow(/JWT_ACCESS_SECRET/);
      }
      for (const host of ["localhost", "127.0.0.1", "127.1.2.3", "[::1]"]) {
        const url = `postgresql://u:p@${host}:5432/x`;
        expect(
          () => requireSecurityEnv(loadEnv({ ...ephemeral, DATABASE_URL: url })),
          host,
        ).not.toThrow();
      }
    });

    it("isLoopbackDatabaseUrl: trampas de host", () => {
      expect(isLoopbackDatabaseUrl("postgresql://u:p@localhost.evil.com:5432/x")).toBe(false);
      expect(isLoopbackDatabaseUrl("postgresql://localhost@evil.com:5432/x")).toBe(false);
      expect(isLoopbackDatabaseUrl("postgresql://u:p@127.0.0.1.evil.com/x")).toBe(false);
      expect(isLoopbackDatabaseUrl("no es una url")).toBe(false);
    });
  });

  it("requireSecurityEnv exige ambos secretos y ordena actual primero, anterior despues", () => {
    expect(() => requireSecurityEnv(loadEnv(valid))).toThrow(
      /JWT_ACCESS_SECRET, DATA_ENCRYPTION_KEY/,
    );
    const env = loadEnv({
      ...valid,
      JWT_ACCESS_SECRET: "a".repeat(32),
      JWT_ACCESS_SECRET_PREVIOUS: "b".repeat(32),
      DATA_ENCRYPTION_KEY: "clave-actual",
    });
    expect(requireSecurityEnv(env)).toEqual({
      jwtAccessSecrets: ["a".repeat(32), "b".repeat(32)],
      encryptionKeys: ["clave-actual"],
    });
  });

  it("separa CORS_ORIGINS por coma", () => {
    const env = loadEnv({ ...valid, CORS_ORIGINS: "http://a.test, https://b.test" });
    expect(env.CORS_ORIGINS).toEqual(["http://a.test", "https://b.test"]);
  });

  it("falla con mensaje claro si NODE_ENV es invalido", () => {
    expect(() => loadEnv({ ...valid, NODE_ENV: "staging" })).toThrow(EnvError);
    expect(() => loadEnv({ ...valid, NODE_ENV: "staging" })).toThrow(/NODE_ENV/);
  });

  it("falla si falta PORT o no es un puerto", () => {
    expect(() => loadEnv({ NODE_ENV: "test", DATABASE_URL: dbUrl })).toThrow(/PORT/);
    expect(() => loadEnv({ ...valid, PORT: "99999" })).toThrow(/PORT/);
  });

  it("falla si LOG_LEVEL o un origen CORS son invalidos", () => {
    expect(() => loadEnv({ ...valid, LOG_LEVEL: "loud" })).toThrow(/LOG_LEVEL/);
    expect(() => loadEnv({ ...valid, CORS_ORIGINS: "no-es-url" })).toThrow(/CORS_ORIGINS/);
  });

  it("exige DATABASE_URL y que sea una URL de Postgres", () => {
    expect(() => loadEnv({ NODE_ENV: "test", PORT: "3001" })).toThrow(/DATABASE_URL/);
    expect(() => loadEnv({ ...valid, DATABASE_URL: "mysql://x/y" })).toThrow(/DATABASE_URL/);
  });

  it("limites de rate limit: sobreescribibles y validados; la sal es obligatoria solo en produccion", () => {
    const env = loadEnv({
      ...valid,
      LOGIN_RATE_LIMIT_MAX: "5",
      LOGIN_RATE_LIMIT_WINDOW_MS: "60000",
    });
    expect(env.LOGIN_RATE_LIMIT_MAX).toBe(5);
    expect(env.LOGIN_RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(() => loadEnv({ ...valid, LOGIN_RATE_LIMIT_MAX: "0" })).toThrow(/LOGIN_RATE_LIMIT_MAX/);
    expect(() => loadEnv({ ...valid, RATE_LIMIT_HASH_SALT: "corta" })).toThrow(
      /RATE_LIMIT_HASH_SALT/,
    );
    expect(() => loadEnv({ ...valid, NODE_ENV: "production", TRUST_PROXY_HOPS: "1" })).toThrow(
      /RATE_LIMIT_HASH_SALT/,
    );
    const prod = loadEnv({
      ...valid,
      NODE_ENV: "production",
      TRUST_PROXY_HOPS: "2",
      RATE_LIMIT_HASH_SALT: "x".repeat(16),
      JWT_ACCESS_SECRET: "j".repeat(32),
      DATA_ENCRYPTION_KEY: "clave",
    });
    expect(prod.RATE_LIMIT_HASH_SALT).toHaveLength(16);
  });

  it("MIGRATOR_DATABASE_URL es opcional pero se valida si viene", () => {
    expect(loadEnv({ ...valid, MIGRATOR_DATABASE_URL: dbUrl }).MIGRATOR_DATABASE_URL).toBe(dbUrl);
    expect(() => loadEnv({ ...valid, MIGRATOR_DATABASE_URL: "nope" })).toThrow(
      /MIGRATOR_DATABASE_URL/,
    );
  });
});

describe("loadMigratorEnv", () => {
  it("solo exige MIGRATOR_DATABASE_URL", () => {
    expect(loadMigratorEnv({ MIGRATOR_DATABASE_URL: dbUrl })).toEqual({
      MIGRATOR_DATABASE_URL: dbUrl,
    });
    expect(() => loadMigratorEnv({})).toThrow(/MIGRATOR_DATABASE_URL/);
  });
});

describe("loadBootstrapEnv", () => {
  const complete: Record<string, string> = {
    BOOTSTRAP_DATABASE_URL: dbUrl,
    MIGRATOR_DB_PASSWORD: "m".repeat(16),
    APP_DB_PASSWORD: "a".repeat(16),
    READONLY_DB_PASSWORD: "r".repeat(16),
  };

  it("parsea un entorno completo y aplica los timeouts por defecto", () => {
    expect(loadBootstrapEnv(complete)).toEqual({
      ...complete,
      APP_IDLE_IN_TX_TIMEOUT_MS: 30_000,
      APP_STATEMENT_TIMEOUT_MS: 15_000,
    });
  });

  it("los timeouts del rol app son configurables y se validan", () => {
    const env = loadBootstrapEnv({
      ...complete,
      APP_IDLE_IN_TX_TIMEOUT_MS: "45000",
      APP_STATEMENT_TIMEOUT_MS: "20000",
    });
    expect(env.APP_IDLE_IN_TX_TIMEOUT_MS).toBe(45_000);
    expect(env.APP_STATEMENT_TIMEOUT_MS).toBe(20_000);
    expect(() => loadBootstrapEnv({ ...complete, APP_STATEMENT_TIMEOUT_MS: "0" })).toThrow(
      /APP_STATEMENT_TIMEOUT_MS/,
    );
  });

  it("exige la URL del superusuario y las tres claves", () => {
    for (const key of Object.keys(complete)) {
      const rest = Object.fromEntries(Object.entries(complete).filter(([name]) => name !== key));
      expect(() => loadBootstrapEnv(rest), key).toThrow(new RegExp(key));
    }
  });

  it("rechaza claves de menos de 16 caracteres", () => {
    expect(() => loadBootstrapEnv({ ...complete, APP_DB_PASSWORD: "corta" })).toThrow(
      /APP_DB_PASSWORD/,
    );
  });
});
