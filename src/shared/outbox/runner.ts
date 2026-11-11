import { Op, Transaction, type Sequelize } from "sequelize";
import { OutboxJobModel } from "../../db/models/outbox-job.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { Clock } from "../clock/index.js";
import { withSystemContext, withTenantContext } from "../tenancy/index.js";
import { computeBackoffMs } from "./backoff.js";
import type { HandlerRegistry, JobContext } from "./handlers.js";
import { sanitizeError } from "./sanitize-error.js";

export interface RunnerLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

const NOOP_LOGGER: RunnerLogger = { info() {}, warn() {}, error() {} };

export interface RunnerConfig {
  /** Jobs que se reclaman por tenant en cada pasada. */
  batchSize: number;
  /** Intentos totales antes de pasar a `failed`. */
  maxAttempts: number;
  /** Cuanto dura la reserva de un job reclamado (ms): tope del handler y plazo para recuperarlo si el proceso cae. */
  leaseMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Tope de pasadas por tenant en una misma corrida de `runOnce` (evita acaparar el proceso). */
  maxBatchesPerTenant: number;
}

export const DEFAULT_RUNNER_CONFIG: RunnerConfig = {
  batchSize: 20,
  maxAttempts: 5,
  leaseMs: 60_000,
  backoffBaseMs: 30_000,
  backoffMaxMs: 3_600_000,
  maxBatchesPerTenant: 25,
};

export interface RunnerDeps {
  sequelize: Sequelize;
  registry: HandlerRegistry;
  config?: Partial<RunnerConfig>;
  logger?: RunnerLogger;
  /** Aleatoriedad del backoff en [0, 1): inyectable para pruebas. */
  jitter?: () => number;
}

export interface RunSummary {
  tenants: number;
  claimed: number;
  done: number;
  retried: number;
  failed: number;
  /** Jobs cuya reserva vencio antes de ejecutarlos o de cerrarlos: otro runner los retoma (idempotencia). */
  lost: number;
  /** Tenants cuya pasada fallo (se registra y se sigue con el resto). */
  tenantErrors: number;
}

export interface RunOnceOptions {
  /** Limita la pasada a estos tenants (operacion dirigida y pruebas). Por defecto, todos. */
  tenantIds?: readonly string[];
}

export interface OutboxRunner {
  /** Una pasada: procesa los jobs vencidos de TODOS los tenants, de a uno por transaccion. Nunca lanza por un job. */
  runOnce(clock: Clock, options?: RunOnceOptions): Promise<RunSummary>;
}

interface Claimed {
  id: string;
  tenantId: string;
  type: JobContext["type"];
  payload: Record<string, unknown>;
  idempotencyKey: string;
  attempts: number;
  leaseUntil: Date;
}

const LEASE_EXPIRED_ERROR = "LeaseExpired: se agotaron los intentos sin completar";

/**
 * Runner del outbox (L03/L08). Estrategia, sin columnas nuevas (el modelo solo tiene pending/done/failed):
 *
 * 1. CLAIM (transaccion corta con `app.tenant_id` del tenant): `SELECT ... FOR UPDATE SKIP LOCKED` de los
 *    `pending` con `nextRunAt <= now`; dos runners nunca toman la misma fila. En la misma transaccion se
 *    suma 1 a `attempts` y se corre `nextRunAt` a `now + leaseMs` (la reserva). Commit: la fila queda libre
 *    de bloqueos pero nadie mas la ve vencida hasta que expire la reserva.
 * 2. EJECUCION (sin transaccion): el handler corre fuera de toda transaccion, con tope de tiempo = reserva.
 * 3. CIERRE (transaccion corta con el mismo tenant): `done`, o reprogramado con backoff, o `failed` si se
 *    agotaron `maxAttempts`. Solo cierra si la fila sigue siendo la reservada por este runner (`attempts`
 *    coincide): si otro la retomo tras vencer la reserva, este cierre no pisa el suyo.
 *
 * Si el proceso cae entre 2 y 3, la reserva vence y el job se reintenta: `attempts` ya estaba sumado, asi
 * que un job que cae siempre termina en `failed` y no en un bucle infinito; el efecto externo no se duplica
 * porque el handler recibe `idempotencyKey`.
 *
 * Aislamiento (D20): `system` solo lista `Tenant`; cada tenant se procesa en SUS transacciones con
 * `app.tenant_id`. `system` no lee `OutboxJob`. LIMITACION: los jobs con `tenantId` nulo (`admin_alert`
 * global) no los puede leer ningun contexto del worker (ver reporte M1-06), asi que este runner no los procesa.
 */
export function createOutboxRunner(deps: RunnerDeps): OutboxRunner {
  const { sequelize, registry } = deps;
  const config: RunnerConfig = { ...DEFAULT_RUNNER_CONFIG, ...deps.config };
  const logger = deps.logger ?? NOOP_LOGGER;
  const backoff = (attempt: number): number =>
    computeBackoffMs(attempt, {
      baseMs: config.backoffBaseMs,
      maxMs: config.backoffMaxMs,
      ...(deps.jitter ? { jitter: deps.jitter } : {}),
    });

  async function listTenantIds(): Promise<string[]> {
    return withSystemContext(sequelize, async () => {
      const tenants = await TenantModel.findAll({ attributes: ["id"], order: [["id", "ASC"]] });
      return tenants.map((tenant) => tenant.id);
    });
  }

  /** Paso 1. Devuelve los jobs reservados y, aparte, cuantos se cerraron como `failed` por agotar intentos. */
  async function claim(
    tenantId: string,
    clock: Clock,
  ): Promise<{ jobs: Claimed[]; exhausted: number }> {
    const now = clock.now();
    const leaseUntil = new Date(now.getTime() + config.leaseMs);
    return withTenantContext(sequelize, tenantId, async ({ transaction }) => {
      const rows = await OutboxJobModel.findAll({
        where: { tenantId, status: "pending", nextRunAt: { [Op.lte]: now } },
        order: [
          ["nextRunAt", "ASC"],
          ["id", "ASC"],
        ],
        limit: config.batchSize,
        lock: Transaction.LOCK.UPDATE,
        skipLocked: true,
        transaction,
      });
      const jobs: Claimed[] = [];
      let exhausted = 0;
      for (const row of rows) {
        if (row.attempts >= config.maxAttempts) {
          // Cayo en el ultimo intento: no se reejecuta, se cierra.
          await row.update({ status: "failed", lastError: LEASE_EXPIRED_ERROR });
          exhausted += 1;
          continue;
        }
        await row.update({ attempts: row.attempts + 1, nextRunAt: leaseUntil });
        jobs.push({
          id: row.id,
          tenantId,
          type: row.type,
          payload: row.payload,
          idempotencyKey: row.idempotencyKey,
          attempts: row.attempts,
          leaseUntil,
        });
      }
      return { jobs, exhausted };
    });
  }

  /** Paso 3. `true` si este runner cerro la fila; `false` si la reserva ya no era suya. */
  async function settle(
    job: Claimed,
    clock: Clock,
    outcome: { ok: true } | { ok: false; error: unknown },
  ): Promise<"done" | "retried" | "failed" | "lost"> {
    const now = clock.now();
    let values: Partial<{
      status: "done" | "failed";
      nextRunAt: Date;
      lastError: string | null;
    }>;
    let result: "done" | "retried" | "failed";
    if (outcome.ok) {
      values = { status: "done", lastError: null };
      result = "done";
    } else if (job.attempts >= config.maxAttempts) {
      values = { status: "failed", lastError: sanitizeError(outcome.error) };
      result = "failed";
    } else {
      values = {
        nextRunAt: new Date(now.getTime() + backoff(job.attempts)),
        lastError: sanitizeError(outcome.error),
      };
      result = "retried";
    }
    const [affected] = await withTenantContext(sequelize, job.tenantId, ({ transaction }) =>
      OutboxJobModel.update(values, {
        where: { tenantId: job.tenantId, id: job.id, status: "pending", attempts: job.attempts },
        transaction,
      }),
    );
    return affected === 1 ? result : "lost";
  }

  /** Paso 2: el handler con su tope de tiempo. Lanza si falla, si falta el handler o si vence la reserva. */
  async function execute(job: Claimed, clock: Clock): Promise<void> {
    const handler = registry.get(job.type);
    if (!handler) throw new Error(`NoHandler: no hay handler registrado para ${job.type}`);
    const remaining = job.leaseUntil.getTime() - clock.now().getTime();
    if (remaining <= 0) throw new Error("LeaseExpired: la reserva vencio antes de ejecutar");
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("HandlerTimeout: el handler excedio la reserva del job"));
      }, remaining);
    });
    try {
      await Promise.race([
        handler({
          id: job.id,
          type: job.type,
          tenantId: job.tenantId,
          payload: Object.freeze({ ...job.payload }),
          idempotencyKey: job.idempotencyKey,
          attempt: job.attempts,
          clock,
          signal: controller.signal,
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function processTenant(tenantId: string, clock: Clock, summary: RunSummary): Promise<void> {
    for (let batch = 0; batch < config.maxBatchesPerTenant; batch += 1) {
      const { jobs, exhausted } = await claim(tenantId, clock);
      summary.failed += exhausted;
      summary.claimed += jobs.length;
      for (const job of jobs) {
        let outcome: { ok: true } | { ok: false; error: unknown };
        try {
          await execute(job, clock);
          outcome = { ok: true };
        } catch (error) {
          outcome = { ok: false, error };
        }
        const result = await settle(job, clock, outcome);
        summary[result] += 1;
        // Solo IDs y tipo en el log: nunca payload ni mensajes de error.
        logger.info(
          { jobId: job.id, tenantId, type: job.type, attempt: job.attempts, result },
          "outbox job",
        );
      }
      if (jobs.length + exhausted < config.batchSize) return;
    }
  }

  return {
    async runOnce(clock, options = {}) {
      const summary: RunSummary = {
        tenants: 0,
        claimed: 0,
        done: 0,
        retried: 0,
        failed: 0,
        lost: 0,
        tenantErrors: 0,
      };
      const all = await listTenantIds();
      const only = options.tenantIds ? new Set(options.tenantIds) : undefined;
      const tenantIds = only ? all.filter((id) => only.has(id)) : all;
      summary.tenants = tenantIds.length;
      for (const tenantId of tenantIds) {
        try {
          await processTenant(tenantId, clock, summary);
        } catch (error) {
          summary.tenantErrors += 1;
          logger.error({ tenantId, error: sanitizeError(error) }, "outbox tenant run failed");
        }
      }
      return summary;
    },
  };
}
