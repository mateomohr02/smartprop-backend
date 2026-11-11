import { defineConfig } from "vitest/config";

/**
 * Pruebas de integracion (y, desde M1-09, de aislamiento): Postgres real con Testcontainers.
 * Viven fuera de `src/` para que `pnpm test` (unitarias, sin Docker) no las recoja.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/integration/**/*.int.test.ts"],
    // El primer pull de postgres:16 puede tardar minutos; despues arranca en pocos segundos.
    hookTimeout: 240_000,
    testTimeout: 60_000,
    // Un contenedor por archivo: los archivos corren en procesos separados y no comparten estado.
    pool: "forks",
  },
});
