import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { stopContainer } from "./stop-container.js";

/** Misma imagen que `docker-compose.test.yml`. */
export const MAILPIT_IMAGE = "axllent/mailpit:v1.21";

export interface TestMailpit {
  /** URL base de la API HTTP de Mailpit, alcanzable desde el host (`http://127.0.0.1:<puerto>`). */
  readonly httpUrl: string;
  stop(): Promise<void>;
}

/**
 * Levanta un Mailpit real y efimero (Testcontainers) para el E2E: el fake de Resend le reenvia cada email aceptado
 * (`MAILPIT_URL` del servidor de fakes) y las pruebas leen los correos de su API HTTP. Ryuk lo elimina aunque el
 * proceso muera sin llamar a `stop()`.
 */
export async function startMailpit(): Promise<TestMailpit> {
  const container: StartedTestContainer = await new GenericContainer(MAILPIT_IMAGE)
    .withExposedPorts(8025)
    .withWaitStrategy(Wait.forHttp("/readyz", 8025).forStatusCode(200))
    .withStartupTimeout(120_000)
    .start();
  let stopped = false;
  return {
    httpUrl: `http://${container.getHost()}:${String(container.getMappedPort(8025))}`,
    async stop() {
      if (stopped) return;
      stopped = true;
      await stopContainer(container);
    },
  };
}
