import { defineConfig } from "vitest/config";

/**
 * Pruebas de latencia (`pnpm test:perf`): Postgres real con Testcontainers, UNA a la vez (el tiempo de pared importa), fuera
 * del gate de integracion. Se corren en el gate de carga de M11 (`docs/desarrollo/estrategia-pruebas.md`).
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/perf/**/*.perf.test.ts"],
    hookTimeout: 300_000,
    testTimeout: 120_000,
    pool: "forks",
    fileParallelism: false,
    globalSetup: ["./test-utils/require-docker.ts"],
    reporters: ["default", "./test-utils/strict-reporter.ts"],
  },
});
