import { pino } from "pino";
import { EnvError, loadWorkerEnv, type WorkerEnv } from "../config/env.js";
import { CloudinaryStorage } from "../integrations/cloudinary/index.js";
import {
  AllowlistEmailSender,
  currentEmailJob,
  FakeEmailSender,
  RecipientRoutingEmailSender,
  ResendEmailSender,
  type EmailSender,
} from "../integrations/email/index.js";
import { createExportStorage } from "../integrations/export-storage/index.js";
import { createMercadoPagoClient } from "../integrations/mercadopago/index.js";
import { HttpSiteRevalidator } from "../integrations/revalidate/index.js";
import { createDefaultCatalogReferenceRegistry } from "../modules/catalog/catalog-references.js";
import { createAesGcmCipher } from "../shared/crypto/index.js";
import { initModels } from "../db/models/index.js";
import { createSequelize } from "../db/sequelize.js";
import { SystemClock, type Clock } from "../shared/clock/index.js";
import { createErrorLogService } from "../shared/errorlog/index.js";
import { createOutboxRunner, HandlerRegistry } from "../shared/outbox/index.js";
import { PgAdvisoryLocker } from "./advisory-lock.js";
import { registerEmailHandlers } from "./handlers/index.js";
import { createRevalidateHandler } from "./handlers/revalidate.handler.js";
import { anonymizeCommercialInquiries } from "./jobs/anonymize-commercial-inquiries.js";
import { checkMetricPartitionHorizon } from "./jobs/check-metric-partition-horizon.js";
import { reassignMergedNeighborhoods } from "./jobs/reassign-neighborhoods.js";
import { runBillingLifecycle } from "./jobs/billing-lifecycle.js";
import { runBillingPendingPoll } from "./jobs/billing-pending-poll.js";
import { reconcilePayments } from "./jobs/reconcile-payments.js";
import { summarizeMetrics } from "./jobs/summarize-metrics.js";
import { sweepMediaOrphans } from "./jobs/sweep-media-orphans.js";
import { sweepPreviewSessions } from "./jobs/sweep-preview-sessions.js";
import { cronTask, createScheduler, type ScheduledTask } from "./scheduler.js";

/** Solo desarrollo y pruebas: `apps/smartprop` en local (en produccion `APP_BASE_URL` es obligatoria). */
const DEFAULT_DEV_APP_BASE_URL = "http://localhost:3001";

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
  const errorLog = createErrorLogService({ sequelize, logger, clock });

  // M6-02: en produccion el worker NO arranca si quedan < 3 dias de particiones de metricas (la ingesta de la API
  // fallaria con 5xx apenas se acaben): el despliegue debio correr `db:ensure-partitions`.
  const horizon = await checkMetricPartitionHorizon({ sequelize, errorLog, logger }, clock);
  if (env.NODE_ENV === "production" && horizon.level === "critical") {
    throw new Error(
      `Quedan ${horizon.days} dias de particiones de MetricEvent (minimo 3): correr db:ensure-partitions antes de arrancar`,
    );
  }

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
  // M5-03: emails de leads (L03) y alertas al equipo de SmartProp (`admin_alert`, D21.1) detras de `EmailSender`.
  // Sin clave de Resend, fuera de produccion, se usa el envio FALSO en memoria (nada sale a internet).
  let sender: EmailSender;
  if (env.RESEND_API_KEY && env.EMAIL_SENDER !== "fake") {
    const real = new ResendEmailSender({
      apiKey: env.RESEND_API_KEY,
      ...(env.RESEND_API_BASE_URL ? { baseUrl: env.RESEND_API_BASE_URL } : {}),
      timeoutMs: env.EMAIL_TIMEOUT_MS,
    });
    if (env.EMAIL_DELIVERY_MODE === "allowlist") {
      // Staging: Resend real pero solo a la lista; el resto se descarta. El log lleva id y tipo del job, nunca direcciones.
      const allowed = env.EMAIL_ALLOWLIST ?? [];
      sender = new AllowlistEmailSender({
        real,
        allowed,
        onDropped: (count) => {
          logger.info(
            { ...currentEmailJob(), dropped: count },
            "email descartado: destinatario fuera de la lista",
          );
        },
      });
      logger.warn(
        { allowlisted: allowed.length },
        "EMAIL_DELIVERY_MODE=allowlist: solo esas direcciones reciben emails; el resto se descarta",
      );
    } else if (env.EMAIL_ALLOWED_RECIPIENTS === undefined) {
      sender = real;
    } else {
      // D30 (solo fuera de produccion: `loadWorkerEnv` rechaza la lista en produccion). Lo que no esta en la lista va al
      // envio local; el aviso lleva solo la cantidad, nunca las direcciones.
      const local: EmailSender = env.EMAIL_LOCAL_BASE_URL
        ? new ResendEmailSender({
            // Clave de relleno: el servidor de fakes solo exige que haya una; la real NUNCA se manda al envio local.
            apiKey: "local-delivery",
            baseUrl: env.EMAIL_LOCAL_BASE_URL,
            timeoutMs: env.EMAIL_TIMEOUT_MS,
          })
        : new FakeEmailSender();
      sender = new RecipientRoutingEmailSender({
        real,
        local,
        allowed: env.EMAIL_ALLOWED_RECIPIENTS,
        onDiverted: (count) => {
          logger.info({ diverted: count }, "[desviado] email enviado al envio local (D30)");
        },
      });
      logger.warn(
        { allowedRecipients: env.EMAIL_ALLOWED_RECIPIENTS.length },
        "EMAIL_ALLOWED_RECIPIENTS activa: solo esas direcciones reciben emails reales; el resto va al envio local",
      );
    }
  } else {
    sender = new FakeEmailSender();
    logger.warn({}, "Resend no configurado: los emails usan el envio falso en memoria");
  }
  // M8-04: archivos privados de las exportaciones a pedido (falso en memoria sin credenciales; en produccion `loadWorkerEnv` exige Cloudinary).
  const exportStorage = createExportStorage(
    env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET
      ? {
          cloudName: env.CLOUDINARY_CLOUD_NAME,
          apiKey: env.CLOUDINARY_API_KEY,
          apiSecret: env.CLOUDINARY_API_SECRET,
          ...(env.CLOUDINARY_API_BASE_URL ? { apiBaseUrl: env.CLOUDINARY_API_BASE_URL } : {}),
        }
      : undefined,
  );
  registerEmailHandlers(registry, {
    sequelize,
    sender,
    logger,
    maxAttempts: env.WORKER_MAX_ATTEMPTS,
    fallbackFromAddress: env.EMAIL_FALLBACK_FROM_ADDRESS ?? "avisos@smartprop.invalid",
    confirmationPerTenantPerHour: env.LEAD_CONFIRMATION_PER_TENANT_PER_HOUR,
    confirmationPerRecipientPerDay: env.LEAD_CONFIRMATION_PER_RECIPIENT_PER_DAY,
    adminAlertRecipients: env.ADMIN_ALERT_EMAIL,
    appBaseUrl: env.APP_BASE_URL ?? DEFAULT_DEV_APP_BASE_URL,
    logoCloudName: env.CLOUDINARY_CLOUD_NAME,
    exportStorage,
  });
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
  // M6-02: horizonte de las particiones diarias de `MetricEvent`. SOLO LECTURA: las crea `db:ensure-partitions`
  // en cada despliegue (rol de migraciones); el worker no tiene credencial de DDL. Alerta si quedan < 60 dias.
  tasks.push(
    cronTask(
      "metrics-horizon",
      env.WORKER_METRICS_HORIZON_CHECK_INTERVAL_MS,
      clock,
      async (now) => {
        await checkMetricPartitionHorizon({ sequelize, errorLog, logger }, now);
      },
      { locker, logger },
    ),
  );
  // L06 (M6-03): resumen nocturno por tenant (03:00 de su zona horaria) y retencion del crudo con resumen. Idempotente.
  tasks.push(
    cronTask(
      "metrics-summary",
      env.WORKER_METRICS_SUMMARY_INTERVAL_MS,
      clock,
      async (now) => {
        const summary = await summarizeMetrics({ sequelize, errorLog, logger }, now);
        if (summary.daysSummarized > 0 || summary.rawDeleted > 0 || summary.tenantErrors > 0)
          logger.info(summary, "metrics summary pass");
      },
      { locker, logger },
    ),
  );
  // D16 (M8-03): conciliacion diaria de pagos con Mercado Pago, por si se perdio un webhook. Idempotente. Sin token, fuera de
  // produccion, usa el cliente FALSO en memoria (`loadWorkerEnv` exige el token en produccion).
  const mercadoPago = createMercadoPagoClient(
    env.MP_ACCESS_TOKEN && env.MERCADOPAGO !== "fake"
      ? {
          accessToken: env.MP_ACCESS_TOKEN,
          ...(env.MP_API_BASE_URL ? { apiBaseUrl: env.MP_API_BASE_URL } : {}),
          ...(env.MP_COLLECTOR_ID ? { collectorId: env.MP_COLLECTOR_ID } : {}),
        }
      : undefined,
    {
      onPolicyReject: () => {
        void errorLog
          .recordError({
            source: "api",
            errorType: "BillingPaymentForeign",
            message:
              "Mercado Pago informo un pago de otra cuenta vendedora o de un tipo de operacion que no es un cobro: no se aplico; revisar",
            route: "worker:billing-policy",
          })
          .catch(() => undefined);
      },
    },
  );
  if (!env.MP_ACCESS_TOKEN || env.MERCADOPAGO === "fake") {
    logger.warn({}, "Mercado Pago no configurado: la conciliacion usa el cliente falso en memoria");
  }
  // L11 (M8-04): ciclo de vida del tenant por suscripcion (gracia, bloqueo, suspension, baja, purga) y retencion de las
  // exportaciones, con el reloj inyectado. Idempotente; aplica todos los pasos pendientes si estuvo caido.
  tasks.push(
    cronTask(
      "billing-lifecycle",
      env.WORKER_BILLING_LIFECYCLE_INTERVAL_MS,
      clock,
      async (now) => {
        const summary = await runBillingLifecycle(
          { sequelize, storage: exportStorage, errorLog, logger },
          now,
        );
        if (
          summary.steps > 0 ||
          summary.exportsExpired > 0 ||
          summary.exportsCleaned > 0 ||
          summary.tenantErrors > 0
        )
          logger.info(summary, "billing lifecycle pass");
      },
      { locker, logger },
    ),
  );
  tasks.push(
    cronTask(
      "billing-reconcile",
      env.WORKER_BILLING_RECONCILE_INTERVAL_MS,
      clock,
      async (now) => {
        const summary = await reconcilePayments(
          {
            sequelize,
            provider: mercadoPago,
            errorLog,
            logger,
            lookbackDays: env.BILLING_RECONCILE_LOOKBACK_DAYS,
          },
          now,
        );
        if (summary.repaired > 0 || summary.unmatched > 0 || summary.tenantErrors > 0)
          logger.info(summary, "billing reconcile pass");
      },
      { locker, logger },
    ),
  );
  // D43.6: consulta los cobros y preaprobaciones pendientes (aprobacion demorada, webhooks perdidos), vence los links vencidos y
  // reintenta el monto de la preaprobacion tras un upgrade. Idempotente; un solo worker lo corre (advisory lock).
  tasks.push(
    cronTask(
      "billing-pending-poll",
      env.WORKER_BILLING_PENDING_POLL_INTERVAL_MS,
      clock,
      async (now) => {
        const summary = await runBillingPendingPoll(
          {
            sequelize,
            provider: mercadoPago,
            errorLog,
            logger,
            lookbackDays: env.BILLING_RECONCILE_LOOKBACK_DAYS,
          },
          now,
        );
        if (
          summary.applied > 0 ||
          summary.expired > 0 ||
          summary.preapprovalsCleared > 0 ||
          summary.tenantErrors > 0
        )
          logger.info(summary, "billing pending poll pass");
      },
      { locker, logger },
    ),
  );
  // M10-02: retencion de consultas comerciales (90 dias desde `createdAt`). Tabla global: una transaccion `system`, sin recorrer tenants.
  tasks.push(
    cronTask(
      "commercial-retention",
      env.WORKER_COMMERCIAL_RETENTION_INTERVAL_MS,
      clock,
      async (now) => {
        await anonymizeCommercialInquiries({ sequelize, logger }, now);
      },
      { locker, logger },
    ),
  );
  // M9-02: sesiones de la vista previa del sitio vencidas (una transaccion por tenant).
  tasks.push(
    cronTask(
      "preview-sessions",
      env.WORKER_PREVIEW_SESSIONS_INTERVAL_MS,
      clock,
      async (now) => {
        const summary = await sweepPreviewSessions({ sequelize, errorLog, logger }, now);
        if (summary.sessionsDeleted > 0 || summary.tenantErrors > 0)
          logger.info(summary, "preview sessions sweep");
      },
      { locker, logger },
    ),
  );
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
