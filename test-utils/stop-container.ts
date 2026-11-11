import { setTimeout as delay } from "node:timers/promises";

/** Lo minimo que se necesita del contenedor de Testcontainers para detenerlo. */
export interface StoppableContainer {
  stop(options: { remove: boolean; removeVolumes: boolean; timeout?: number }): Promise<unknown>;
}

export interface StopContainerOptions {
  /** Intentos totales (por defecto 4). */
  attempts?: number;
  /** Espera entre intentos en ms; crece de a una vez por intento (por defecto 500). */
  backoffMs?: number;
  /** Aviso cuando el contenedor no pudo eliminarse pero ya no hace falta (por defecto, `process.emitWarning`). */
  warn?: (message: string) => void;
}

function dockerStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const direct = (error as { statusCode?: unknown }).statusCode;
  if (typeof direct === "number") return direct;
  const text = (error as { message?: unknown }).message;
  const match = /HTTP code (\d{3})/.exec(typeof text === "string" ? text : "");
  return match ? Number(match[1]) : undefined;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** El contenedor ya no existe, o ya lo esta eliminando otro (Ryuk, un `stop` anterior): el objetivo se cumplio. */
function isAlreadyGone(error: unknown): boolean {
  return (
    dockerStatus(error) === 404 ||
    /no such container|removal of container .* is already in progress/i.test(messageOf(error))
  );
}

/** Carrera del daemon: se pidio eliminar un contenedor que todavia figura como "running". */
function isStillRunning(error: unknown): boolean {
  return (
    dockerStatus(error) === 409 &&
    /is running|stop the container before removing/i.test(messageOf(error))
  );
}

/**
 * Detiene y elimina un contenedor de pruebas de forma idempotente y tolerante a las carreras del daemon:
 * - 404 / "ya se esta eliminando": ya no hay nada que hacer.
 * - 409 "container is running" (observado una vez al cerrar): se reintenta con espera; si sigue igual tras los
 *   intentos, el contenedor ya estaba parado o por morir y Ryuk (Testcontainers) lo elimina al salir, asi que se
 *   avisa y NO se falla la prueba por ello.
 * - Cualquier otro error (permisos, daemon caido...) se propaga: no se esconden fallos reales.
 */
export async function stopContainer(
  container: StoppableContainer,
  options: StopContainerOptions = {},
): Promise<void> {
  const attempts = options.attempts ?? 4;
  const backoffMs = options.backoffMs ?? 500;
  const warn = options.warn ?? ((message: string) => process.emitWarning(message));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await container.stop({ remove: true, removeVolumes: true, timeout: 10_000 });
      return;
    } catch (error) {
      if (isAlreadyGone(error)) return;
      if (!isStillRunning(error)) throw error;
      if (attempt === attempts) {
        warn(
          `El contenedor de pruebas sigue figurando como "running" tras ${attempts} intentos de eliminarlo (HTTP 409); lo recoge Ryuk.`,
        );
        return;
      }
      await delay(backoffMs * attempt);
    }
  }
}
