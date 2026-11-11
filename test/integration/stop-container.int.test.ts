import { describe, expect, it } from "vitest";
import { stopContainer, type StoppableContainer } from "../../test-utils/stop-container.js";

/** Error con la forma que produce docker-modem. */
function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(`(HTTP code ${statusCode}) ${message}`), { statusCode });
}

function scripted(outcomes: Array<Error | "ok">): StoppableContainer & { calls: number } {
  const container = {
    calls: 0,
    stop() {
      const outcome = outcomes[Math.min(container.calls, outcomes.length - 1)];
      container.calls += 1;
      return outcome === "ok" || outcome === undefined
        ? Promise.resolve()
        : Promise.reject(outcome);
    },
  };
  return container;
}

const fast = { backoffMs: 1 };
const running = (): Error =>
  dockerError(
    409,
    "unexpected - cannot remove container: container is running: stop the container before removing",
  );

describe("stopContainer · teardown de Testcontainers tolerante a carreras del daemon", () => {
  it("camino feliz: un solo intento", async () => {
    const container = scripted(["ok"]);
    await stopContainer(container, fast);
    expect(container.calls).toBe(1);
  });

  it("409 'container is running' una vez: reintenta y termina bien", async () => {
    const container = scripted([running(), "ok"]);
    await stopContainer(container, fast);
    expect(container.calls).toBe(2);
  });

  it("409 persistente: avisa (no falla) tras agotar los intentos", async () => {
    const container = scripted([running()]);
    const warnings: string[] = [];
    await stopContainer(container, { ...fast, attempts: 3, warn: (m) => warnings.push(m) });
    expect(container.calls).toBe(3);
    expect(warnings).toHaveLength(1);
  });

  it("404 / 'ya se esta eliminando': ya no hay nada que hacer, sin reintentar", async () => {
    for (const error of [
      dockerError(404, "no such container"),
      dockerError(409, "removal of container abc is already in progress"),
    ]) {
      const container = scripted([error]);
      await stopContainer(container, fast);
      expect(container.calls).toBe(1);
    }
  });

  it("un error real (daemon caido, permisos) se propaga: no se esconde", async () => {
    const container = scripted([dockerError(500, "server error")]);
    await expect(stopContainer(container, fast)).rejects.toThrow(/server error/);
    expect(container.calls).toBe(1);
    const other = scripted([new Error("connect ECONNREFUSED")]);
    await expect(stopContainer(other, fast)).rejects.toThrow(/ECONNREFUSED/);
  });
});
