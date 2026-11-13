import { pino } from "pino";
import { EnvError, loadWorkerEnv, type WorkerEnv } from "../config/env.js";
import { initModels } from "../db/models/index.js";
import { createSequelize } from "../db/sequelize.js";
import { SystemClock, type Clock } from "../shared/clock/index.js";
import { createOutboxRunner, HandlerRegistry } from "../shared/outbox/index.js";
import { PgAdvisoryLocker } from "./advisory-lock.js";
import { registerProvisionalHandlers } from "./provisional-handlers.js";
import { createScheduler, type ScheduledTask } from "./scheduler.js";

/**
 * Entrypoint del worker (mismo codigo que la API, proceso aparte: `pnpm start:worker`). No abre puerto
 * HTTP. Procesa el outbox con `SKIP LOCKED` (seguro con varias replicas) y deja listo el lugar de los
 * crons, que van protegidos por advisory lock (`cronTask`).
 */
async function main(): Promise<void> {
  let env: WorkerEnv;
  try {
    env = loadWorkerEnv();
  } catch (error) {
    if (error instanceof EnvError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  const logger = pino({ level: env.LOG_LEVEL });
  const clock: Clock = new SystemClock();
  const sequelize = createSequelize(env.DATABASE_URL, { poolMax: 5 });
  initModels(sequelize);
  const locker = new PgAdvisoryLocker(env.DATABASE_URL, logger);

  // Los handlers reales (email, revalidate, admin_alert) se registran en los hitos que los implementan.
  const registry = new HandlerRegistry();
  // Provisional hasta M5 (integracion de email): `admin_alert` se valida, se registra sin datos personales
  // y termina `done` en vez de fallar. No envia ningun email. Ver `provisional-handlers.ts`.
  registerProvisionalHandlers(registry, logger);
  const runner = createOutboxRunner({
    sequelize,
    registry,
    logger,
    config: {
      batchSize: env.WORKER_BATCH_SIZE,
      maxAttempts: env.WORKER_MAX_ATTEMPTS,
      leaseMs: env.WORKER_LEASE_MS,
      backoffBaseMs: env.WORKER_BACKOFF_BASE_MS,
      backoffMaxMs: env.WORKER_BACKOFF_MAX_MS,
    },
  });

  const tasks: ScheduledTask[] = [
    {
      name: "outbox",
      everyMs: env.WORKER_POLL_INTERVAL_MS,
      async run() {
        const summary = await runner.runOnce(clock);
        if (summary.claimed > 0 || summary.tenantErrors + summary.globalErrors > 0)
          logger.info(summary, "outbox pass");
      },
    },
    // Crons del cron nocturno (resumenes, retencion, conciliacion...): `cronTask(name, everyMs, clock, fn, { locker, logger })`.
  ];
  const scheduler = createScheduler(tasks, logger);
  scheduler.start();
  logger.info({ tasks: tasks.map((task) => task.name) }, "worker started");

  let closing = false;
  const shutdown = (signal: string): void => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, "worker stopping");
    void scheduler
      .stop()
      .then(() => locker.close())
      .then(() => sequelize.close())
      .then(
        () => process.exit(0),
        () => process.exit(1),
      );
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "worker failed to start");
  process.exit(1);
});
