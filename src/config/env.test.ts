import { describe, expect, it } from "vitest";
import { EnvError, loadBootstrapEnv, loadEnv, loadMigratorEnv } from "./env.js";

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
    expect(() => loadEnv({ ...valid, NODE_ENV: "production" })).toThrow(/RATE_LIMIT_HASH_SALT/);
    const prod = loadEnv({
      ...valid,
      NODE_ENV: "production",
      RATE_LIMIT_HASH_SALT: "x".repeat(16),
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
