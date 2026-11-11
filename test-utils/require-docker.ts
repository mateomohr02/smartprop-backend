import { getContainerRuntimeClient } from "testcontainers";

/**
 * `globalSetup` de las suites con Postgres real (integracion y aislamiento). Si Docker no responde, la
 * corrida ENTERA aborta ANTES de cargar ninguna prueba y con un mensaje que dice que hacer. Sin esto,
 * cada archivo fallaba en su `beforeAll` con "Could not find a working container runtime strategy" y
 * Vitest lo mostraba como "N skipped": facil de leer como "no paso nada". Una suite bloqueante no
 * puede pasar ni parecer saltada porque Docker este apagado.
 */
export default async function requireDocker(): Promise<void> {
  try {
    const client = await getContainerRuntimeClient();
    await client.container.dockerode.ping();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      [
        "",
        "DOCKER NO DISPONIBLE: las pruebas de integracion y de aislamiento usan Postgres real",
        "(Testcontainers) y NO se pueden saltear. Inicie Docker Desktop (o el daemon de Docker) y",
        "repita la corrida. Esta suite es una compuerta bloqueante: sin Docker, falla.",
        `Detalle: ${reason}`,
        "",
      ].join("\n"),
    );
  }
}
