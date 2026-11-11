import { describe, expect, it } from "vitest";
import { EnvError, loadWorkerEnv } from "./env.js";

const base = { NODE_ENV: "test", DATABASE_URL: "postgresql://u:p@localhost:5434/db" };

describe("loadWorkerEnv", () => {
  it("no exige PORT y aplica defaults seguros", () => {
    expect(loadWorkerEnv(base)).toEqual({
      NODE_ENV: "test",
      DATABASE_URL: base.DATABASE_URL,
      LOG_LEVEL: "info",
      WORKER_POLL_INTERVAL_MS: 5_000,
      WORKER_BATCH_SIZE: 20,
      WORKER_MAX_ATTEMPTS: 5,
      WORKER_LEASE_MS: 60_000,
      WORKER_BACKOFF_BASE_MS: 30_000,
      WORKER_BACKOFF_MAX_MS: 3_600_000,
    });
  });

  it("toma los valores del entorno", () => {
    const env = loadWorkerEnv({ ...base, WORKER_MAX_ATTEMPTS: "8", WORKER_BATCH_SIZE: "3" });
    expect(env.WORKER_MAX_ATTEMPTS).toBe(8);
    expect(env.WORKER_BATCH_SIZE).toBe(3);
  });

  it("rechaza valores invalidos", () => {
    expect(() => loadWorkerEnv({ ...base, WORKER_MAX_ATTEMPTS: "0" })).toThrow(EnvError);
    expect(() => loadWorkerEnv({ ...base, WORKER_LEASE_MS: "abc" })).toThrow(/WORKER_LEASE_MS/);
    expect(() => loadWorkerEnv({ NODE_ENV: "test" })).toThrow(/DATABASE_URL/);
    expect(() =>
      loadWorkerEnv({ ...base, WORKER_BACKOFF_BASE_MS: "100", WORKER_BACKOFF_MAX_MS: "10" }),
    ).toThrow(/WORKER_BACKOFF_MAX_MS/);
  });
});
