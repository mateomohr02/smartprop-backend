import { defineConfig } from "vitest/config";

/**
 * Suite de aislamiento (bloqueante, SEC-01/02/09..15): Postgres real, rol `app`, dos tenants.
 * Aparte de `test:integration` para poder correrla sola como compuerta de despliegue.
 *
 * Es una compuerta: Docker apagado aborta la corrida con un mensaje claro (`require-docker`), y 0 pruebas
 * o cualquier prueba saltada hacen fallar el proceso (`strict-reporter`).
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/isolation/**/*.iso.test.ts"],
    hookTimeout: 240_000,
    testTimeout: 60_000,
    pool: "forks",
    globalSetup: ["./test-utils/require-docker.ts"],
    reporters: ["default", "./test-utils/strict-reporter.ts"],
  },
});
