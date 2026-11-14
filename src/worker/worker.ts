import { pino } from "pino";
import { EnvError, loadWorkerEnv, type WorkerEnv } from "../config/env.js";
import { CloudinaryStorage } from "../integrations/cloudinary/index.js";
import { HttpSiteRevalidator } from "../integrations/revalidate/index.js";
import { createDefaultCatalogReferenceRegistry } from "../modules/catalog/catalog-references.js";
import { createAesGcmCipher } from "../shared/crypto/index.js";
import { initModels } from "../db/models/index.js";
import { createSequelize } from "../db/sequelize.js";
import { SystemClock, type Clock } from "../shared/clock/index.js";
import { createOutboxRunner, HandlerRegistry } from "../shared/outbox/index.js";
import { PgAdvisoryLocker } from "./advisory-lock.js";
import { registerProvisionalHandlers } from "./provisional-handlers.js";
import { createRevalidateHandler } from "./handlers/revalidate.handler.js";
import { createPgPartitionAdmin, ensureMetricPartitions } from "./jobs/ensure-metric-partitions.js";
import { reassignMergedNeighborhoods } from "./jobs/reassign-neighborhoods.js";
import { sweepMediaOrphans } from "./jobs/sweep-media-orphans.js";
import { cronTask, createScheduler, type ScheduledTask } from "./scheduler.js";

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

  // Los handlers reales (email, admin_alert) se registran en los hitos que los implementan.
  const registry = new HandlerRegistry();
  // L08 (M3-05): revalida el sitio del tenant. El secreto de cada tenant se descifra con la clave maestra.
  const cipher = createAesGcmCipher(
    [env.DATA_ENCRYPTION_KEY, env.DATA_ENCRYPTION_KEY_PREVIOUS].filter(
      (key): key is string => !!key,
    ),
  );
  registry.register(
    "revalidate",
    createRevalidateHandler({
      sequelize,
      revalidator: new HttpSiteRevalidator({ timeoutMs: env.REVALIDATE_TIMEOUT_MS }),
      cipher,
      logger,
      maxAttempts: env.WORKER_MAX_ATTEMPTS,
    }),
  );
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

  const references = createDefaultCatalogReferenceRegistry();
  const storage =
    env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET
      ? new CloudinaryStorage({
          cloudName: env.CLOUDINARY_CLOUD_NAME,
          apiKey: env.CLOUDINARY_API_KEY,
          apiSecret: env.CLOUDINARY_API_SECRET,
          ...(env.CLOUDINARY_API_BASE_URL ? { apiBaseUrl: env.CLOUDINARY_API_BASE_URL } : {}),
        })
      : undefined;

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
    // D9: reasigna `Property.neighborhoodId` tras una fusion de barrios, una transaccion por tenant.
    cronTask(
      "catalog-reassign",
      env.WORKER_CATALOG_REASSIGN_INTERVAL_MS,
      clock,
      async (now) => {
        const summary = await reassignMergedNeighborhoods(
          { sequelize, references: references.tenantReferences(), logger },
          now,
        );
        if (Object.values(summary.reassigned).some((n) => n > 0) || summary.tenantErrors > 0)
          logger.info(summary, "catalog reassign pass");
      },
      { locker, logger },
    ),
    // Crons del cron nocturno (resumenes, retencion, conciliacion...): `cronTask(name, everyMs, clock, fn, { locker, logger })`.
  ];
  // M6-02: particiones diarias de `MetricEvent`. Necesita una conexion con DDL (el rol `app` no puede).
  if (env.PARTITION_ADMIN_DATABASE_URL) {
    const admin = createPgPartitionAdmin(env.PARTITION_ADMIN_DATABASE_URL);
    tasks.push(
      cronTask(
        "metrics-partitions",
        env.WORKER_METRICS_PARTITIONS_INTERVAL_MS,
        clock,
        async (now) => {
          const summary = await ensureMetricPartitions({ admin, logger }, now);
          if (summary.created.length > 0)
            logger.info({ created: summary.created.length }, "metrics partitions pass");
        },
        { locker, logger },
      ),
    );
  } else {
    logger.warn(
      {},
      "PARTITION_ADMIN_DATABASE_URL no configurada: las particiones de metricas no se crean solas",
    );
  }
  if (storage) {
    const mediaStorage = storage;
    tasks.push(
      cronTask(
        "media-orphans",
        env.WORKER_MEDIA_SWEEP_INTERVAL_MS,
        clock,
        async (now) => {
          const summary = await sweepMediaOrphans(
            {
              sequelize,
              storage: mediaStorage,
              logger,
              graceMs: env.MEDIA_ORPHAN_GRACE_HOURS * 3_600_000,
            },
            now,
          );
          if (summary.orphans > 0 || summary.tenantErrors > 0)
            logger.info(summary, "media orphan sweep");
        },
        { locker, logger },
      ),
    );
  } else {
    logger.warn({}, "Cloudinary no configurado: el barrido de huerfanos de medios no se programa");
  }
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
