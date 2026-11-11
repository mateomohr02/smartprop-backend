import type { Clock } from "../shared/clock/index.js";
import type { RunnerLogger } from "../shared/outbox/index.js";
import { sanitizeError } from "../shared/outbox/index.js";
import { runCron, type CronDeps } from "./cron.js";

export interface ScheduledTask {
  name: string;
  /** Espera entre el fin de una ejecucion y el inicio de la siguiente (ms). */
  everyMs: number;
  run(): Promise<void>;
}

export interface Scheduler {
  start(): void;
  /** Deja de programar y espera a que terminen las ejecuciones en curso (cierre ordenado). */
  stop(): Promise<void>;
}

/**
 * Ejecuta cada tarea en un bucle propio: nunca se solapa consigo misma y un error no corta el bucle.
 * El plazo real de espera usa timers; la HORA de la logica de negocio sale del `Clock` que recibe cada tarea.
 */
export function createScheduler(tasks: ScheduledTask[], logger?: RunnerLogger): Scheduler {
  let stopped = true;
  const timers = new Map<string, NodeJS.Timeout>();
  const inFlight = new Set<Promise<void>>();

  function schedule(task: ScheduledTask): void {
    if (stopped) return;
    timers.set(
      task.name,
      setTimeout(() => {
        timers.delete(task.name);
        const running = task
          .run()
          .catch((error: unknown) => {
            logger?.error(
              { task: task.name, error: sanitizeError(error) },
              "tarea programada fallo",
            );
          })
          .finally(() => {
            inFlight.delete(running);
            schedule(task);
          });
        inFlight.add(running);
      }, task.everyMs),
    );
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      for (const task of tasks) {
        // Primera ejecucion inmediata, luego cada `everyMs`.
        const first = task
          .run()
          .catch((error: unknown) => {
            logger?.error(
              { task: task.name, error: sanitizeError(error) },
              "tarea programada fallo",
            );
          })
          .finally(() => {
            inFlight.delete(first);
            schedule(task);
          });
        inFlight.add(first);
      }
    },
    async stop() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      await Promise.allSettled([...inFlight]);
    },
  };
}

/** Tarea programada protegida por candado: solo una replica la ejecuta (ver `runCron`). */
export function cronTask(
  name: string,
  everyMs: number,
  clock: Clock,
  task: (clock: Clock) => Promise<void>,
  deps: CronDeps,
): ScheduledTask {
  return {
    name: `cron:${name}`,
    everyMs,
    async run() {
      await runCron(name, clock, task, deps);
    },
  };
}
