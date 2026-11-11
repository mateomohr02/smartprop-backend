import { describe, expect, it } from "vitest";
import { EnvError, loadEnv, loadMigratorEnv } from "./env.js";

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
