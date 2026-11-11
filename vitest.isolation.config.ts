import { defineConfig } from "vitest/config";

/**
 * Suite de aislamiento (bloqueante, SEC-01/02/09..14): Postgres real, rol `app`, dos tenants.
 * Aparte de `test:integration` para poder correrla sola como compuerta de despliegue.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/isolation/**/*.iso.test.ts"],
    hookTimeout: 240_000,
    testTimeout: 60_000,
    pool: "forks",
  },
});
