import { describe, expect, it } from "vitest";
import { EnvError, loadWorkerEnv } from "./env.js";

const base = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://u:p@localhost:5434/db",
  DATA_ENCRYPTION_KEY: "a".repeat(43) + "=",
};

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
      DATA_ENCRYPTION_KEY: base.DATA_ENCRYPTION_KEY,
      REVALIDATE_TIMEOUT_MS: 10_000,
      WORKER_CATALOG_REASSIGN_INTERVAL_MS: 300_000,
      WORKER_MEDIA_SWEEP_INTERVAL_MS: 86_400_000,
      MEDIA_ORPHAN_GRACE_HOURS: 24,
      WORKER_METRICS_HORIZON_CHECK_INTERVAL_MS: 86_400_000,
      WORKER_METRICS_SUMMARY_INTERVAL_MS: 900_000,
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
    expect(() => loadWorkerEnv({ NODE_ENV: "test", DATABASE_URL: base.DATABASE_URL })).toThrow(
      /DATA_ENCRYPTION_KEY/,
    );
    expect(() => loadWorkerEnv({ ...base, REVALIDATE_TIMEOUT_MS: "60000" })).toThrow(
      /REVALIDATE_TIMEOUT_MS/,
    );
    expect(() => loadWorkerEnv({ ...base, CLOUDINARY_CLOUD_NAME: "x" })).toThrow(/CLOUDINARY/);
    expect(() =>
      loadWorkerEnv({ ...base, WORKER_BACKOFF_BASE_MS: "100", WORKER_BACKOFF_MAX_MS: "10" }),
    ).toThrow(/WORKER_BACKOFF_MAX_MS/);
  });
});
