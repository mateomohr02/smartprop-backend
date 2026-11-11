import type { Clock } from "../shared/clock/index.js";
import type { RunnerLogger } from "../shared/outbox/index.js";
import type { AdvisoryLocker } from "./advisory-lock.js";

export type CronResult = { ran: true } | { ran: false; reason: "locked" };

export interface CronDeps {
  locker: AdvisoryLocker;
  logger?: RunnerLogger;
}

/**
 * Corre `task` solo si este proceso obtiene el candado `cron:<name>`; con varias replicas, solo una lo
 * ejecuta a la vez y las demas siguen de largo (sin esperar). El candado se suelta siempre, aunque la tarea
 * falle (el error se propaga a quien llama). La tarea debe ser IDEMPOTENTE por su cuenta (p. ej. un
 * dia de negocio ya resumido no se vuelve a resumir): el candado evita la concurrencia, no la repeticion.
 */
export async function runCron(
  name: string,
  clock: Clock,
  task: (clock: Clock) => Promise<void>,
  deps: CronDeps,
): Promise<CronResult> {
  const handle = await deps.locker.tryAcquire(`cron:${name}`);
  if (!handle) {
    deps.logger?.info({ cron: name }, "cron omitido: lo ejecuta otra instancia");
    return { ran: false, reason: "locked" };
  }
  try {
    await task(clock);
    return { ran: true };
  } finally {
    await handle.release();
  }
}
