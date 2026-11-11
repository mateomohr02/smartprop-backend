import { Op, Transaction, type Sequelize } from "sequelize";
import { OutboxJobModel } from "../../db/models/outbox-job.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import {
  createOutboxGlobalRepository,
  type GlobalSettleValues,
} from "../../db/repositories/outbox-global.repository.js";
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
  /** Jobs que se procesan por tenant en cada ronda (un lote). */
  batchSize: number;
  /** Intentos totales antes de pasar a `failed`. */
  maxAttempts: number;
  /** Cuanto dura la reserva de UN job reclamado (ms): tope del handler y plazo para recuperarlo si el proceso cae. */
  leaseMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  /** Tope de rondas (un lote por tenant en cada una) en una misma corrida de `runOnce`. */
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
  /**
   * Jobs cuya reserva se perdio: vencio mientras corrian y otro runner los retomo, o vencio antes de
   * ejecutarlos (en ese caso se devuelven sin consumir el intento).
   */
  lost: number;
  /** Tenants cuya pasada fallo (se registra y se sigue con el resto). */
  tenantErrors: number;
  /** Pasadas de alertas globales (sin tenant) que fallaron. */
  globalErrors: number;
}

export interface RunOnceOptions {
  /** Limita la pasada a estos tenants (operacion dirigida y pruebas). Por defecto, todos. */
  tenantIds?: readonly string[];
  /**
   * Procesa tambien los jobs globales (`tenantId` nulo, solo `admin_alert`) bajo contexto `system`.
   * Por defecto: si, salvo que se limite la pasada con `tenantIds` (una operacion dirigida no toca lo global).
   */
  includeGlobal?: boolean;
}

export interface OutboxRunner {
  /**
   * Una pasada por rondas: en cada ronda procesa UN lote (`batchSize`) por tenant con trabajo, en orden
   * estable, de modo que un tenant con miles de jobs no demora a los demas. Nunca lanza por un job.
   */
  runOnce(clock: Clock, options?: RunOnceOptions): Promise<RunSummary>;
}

interface Claimed {
  id: string;
  /** `null` = alerta global (sin tenant), procesada bajo contexto `system`. */
  tenantId: string | null;
  type: JobContext["type"];
  payload: Record<string, unknown>;
  idempotencyKey: string;
  attempts: number;
  leaseUntil: Date;
}

type ClaimResult = { kind: "job"; job: Claimed } | { kind: "exhausted" } | { kind: "empty" };
type SettleValues = Partial<{
  status: "done" | "failed";
  nextRunAt: Date;
  lastError: string | null;
}>;
type Outcome = { ok: true } | { ok: false; error: unknown };

const LEASE_EXPIRED_ERROR = "LeaseExpired: se agotaron los intentos sin completar";

/**
 * Runner del outbox (L03/L08). Estrategia, sin columnas nuevas (el modelo solo tiene pending/done/failed).
 * La reserva es POR JOB: cada job se reclama, se ejecuta y se cierra antes de reclamar el siguiente, de
 * modo que la reserva de un job nunca vence esperando a los anteriores de su lote.
 *
 * 1. CLAIM (transaccion corta con `app.tenant_id` del tenant): `SELECT ... FOR UPDATE SKIP LOCKED` de UN
 *    `pending` con `nextRunAt <= now`; dos runners nunca toman la misma fila. En la misma transaccion se
 *    suma 1 a `attempts` y se corre `nextRunAt` a `now + leaseMs` (la reserva). Commit: la fila queda libre
 *    de bloqueos pero nadie mas la ve vencida hasta que expire la reserva.
 * 2. EJECUCION (sin transaccion): el handler corre fuera de toda transaccion, con tope de tiempo = reserva.
 *    Si la reserva ya vencio antes de empezar, el job se DEVUELVE sin consumir el intento.
 * 3. CIERRE (transaccion corta con el mismo tenant): `done`, o reprogramado con backoff, o `failed` si se
 *    agotaron `maxAttempts`. Solo cierra si la fila sigue siendo la reservada por este runner (`attempts`
 *    coincide): si otro la retomo tras vencer la reserva, este cierre no pisa el suyo.
 *
 * Si el proceso cae entre 2 y 3, la reserva vence y el job se reintenta: `attempts` ya estaba sumado, asi
 * que un job que cae siempre termina en `failed` y no en un bucle infinito; el efecto externo no se duplica
 * porque el handler recibe `idempotencyKey`.
 *
 * Equidad: `runOnce` reparte el trabajo en rondas; cada ronda procesa un lote por tenant (round-robin).
 *
 * Aislamiento (D20 y su segunda ampliacion): `system` lista `Tenant`; cada tenant se procesa en SUS
 * transacciones con `app.tenant_id`. Aparte, `system` lee y actualiza SOLO los `OutboxJob` con `tenantId`
 * nulo (`admin_alert` global; migracion 010) mediante `OutboxGlobalRepository`, con la misma estrategia.
 * Nunca ve filas de un tenant.
 */
export function createOutboxRunner(deps: RunnerDeps): OutboxRunner {
  const { sequelize, registry } = deps;
  const config: RunnerConfig = { ...DEFAULT_RUNNER_CONFIG, ...deps.config };
  const logger = deps.logger ?? NOOP_LOGGER;
  const globalRepo = createOutboxGlobalRepository(sequelize);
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

  /** Paso 1 de un tenant: reserva UN job. */
  async function claimTenant(tenantId: string, clock: Clock): Promise<ClaimResult> {
    const now = clock.now();
    const leaseUntil = new Date(now.getTime() + config.leaseMs);
    return withTenantContext(sequelize, tenantId, async ({ transaction }): Promise<ClaimResult> => {
      const row = await OutboxJobModel.findOne({
        where: { tenantId, status: "pending", nextRunAt: { [Op.lte]: now } },
        order: [
          ["nextRunAt", "ASC"],
          ["id", "ASC"],
        ],
        lock: Transaction.LOCK.UPDATE,
        skipLocked: true,
        transaction,
      });
      if (!row) return { kind: "empty" };
      if (row.attempts >= config.maxAttempts) {
        // Cayo en el ultimo intento: no se reejecuta, se cierra.
        await row.update({ status: "failed", lastError: LEASE_EXPIRED_ERROR });
        return { kind: "exhausted" };
      }
      await row.update({ attempts: row.attempts + 1, nextRunAt: leaseUntil });
      return {
        kind: "job",
        job: {
          id: row.id,
          tenantId,
          type: row.type,
          payload: row.payload,
          idempotencyKey: row.idempotencyKey,
          attempts: row.attempts,
          leaseUntil,
        },
      };
    });
  }

  async function claimGlobal(clock: Clock): Promise<ClaimResult> {
    const now = clock.now();
    const leaseUntil = new Date(now.getTime() + config.leaseMs);
    const result = await globalRepo.claimNext({
      now,
      leaseUntil,
      maxAttempts: config.maxAttempts,
      exhaustedError: LEASE_EXPIRED_ERROR,
    });
    if (result.kind !== "job") return result;
    return { kind: "job", job: { ...result.job, tenantId: null, leaseUntil } };
  }

  const claim = (scope: string | null, clock: Clock): Promise<ClaimResult> =>
    scope === null ? claimGlobal(clock) : claimTenant(scope, clock);

  async function settleTenant(
    job: Claimed & { tenantId: string },
    values: SettleValues,
  ): Promise<number> {
    const [affected] = await withTenantContext(sequelize, job.tenantId, ({ transaction }) =>
      OutboxJobModel.update(values, {
        where: {
          tenantId: job.tenantId,
          id: job.id,
          status: "pending",
          attempts: job.attempts,
        },
        transaction,
      }),
    );
    return affected;
  }

  /** Devuelve la reserva sin consumir el intento: el handler no llego a ejecutarse. */
  async function release(job: Claimed, clock: Clock): Promise<number> {
    const now = clock.now();
    if (job.tenantId === null)
      return globalRepo.release({ id: job.id, attempts: job.attempts, now });
    const tenantId = job.tenantId;
    const [affected] = await withTenantContext(sequelize, tenantId, ({ transaction }) =>
      OutboxJobModel.update(
        { attempts: job.attempts - 1, nextRunAt: now },
        { where: { tenantId, id: job.id, status: "pending", attempts: job.attempts }, transaction },
      ),
    );
    return affected;
  }

  /** Paso 3. Devuelve el resultado, o `lost` si la reserva ya no era de este runner. */
  async function settle(
    job: Claimed,
    clock: Clock,
    outcome: Outcome,
  ): Promise<"done" | "retried" | "failed" | "lost"> {
    const now = clock.now();
    let values: SettleValues;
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
    let affected: number;
    if (job.tenantId === null) {
      const globalValues: GlobalSettleValues = {
        status: values.status ?? null,
        nextRunAt: values.nextRunAt ?? null,
        lastError: values.lastError ?? null,
      };
      affected = await globalRepo.settle({
        id: job.id,
        attempts: job.attempts,
        values: globalValues,
        now,
      });
    } else {
      affected = await settleTenant({ ...job, tenantId: job.tenantId }, values);
    }
    return affected === 1 ? result : "lost";
  }

  /**
   * Paso 2: el handler con su tope de tiempo. Devuelve `expired` si la reserva ya habia vencido (no se
   * ejecuto nada); lanza si el handler falla, si falta o si vence la reserva mientras corre.
   */
  async function execute(job: Claimed, clock: Clock): Promise<"ran" | "expired"> {
    const handler = registry.get(job.type);
    if (!handler) throw new Error(`NoHandler: no hay handler registrado para ${job.type}`);
    const remaining = job.leaseUntil.getTime() - clock.now().getTime();
    if (remaining <= 0) return "expired";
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
    return "ran";
  }

  /**
   * Un lote de un tenant (o de las alertas globales si `scope` es null): hasta `batchSize` jobs, cada uno
   * reclamado justo antes de ejecutarse. `true` si el lote se lleno (puede haber mas trabajo).
   */
  async function processBatch(
    scope: string | null,
    clock: Clock,
    summary: RunSummary,
  ): Promise<boolean> {
    let handled = 0;
    while (handled < config.batchSize) {
      const claimed = await claim(scope, clock);
      if (claimed.kind === "empty") return false;
      handled += 1;
      if (claimed.kind === "exhausted") {
        summary.failed += 1;
        continue;
      }
      const job = claimed.job;
      summary.claimed += 1;
      let outcome: Outcome;
      try {
        if ((await execute(job, clock)) === "expired") {
          await release(job, clock);
          summary.claimed -= 1; // no consumio intento ni ejecuto: no cuenta como reclamado
          summary.lost += 1;
          continue;
        }
        outcome = { ok: true };
      } catch (error) {
        outcome = { ok: false, error };
      }
      const result = await settle(job, clock, outcome);
      summary[result] += 1;
      // Solo IDs y tipo en el log: nunca payload ni mensajes de error.
      logger.info(
        { jobId: job.id, tenantId: scope, type: job.type, attempt: job.attempts, result },
        "outbox job",
      );
    }
    return true;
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
        globalErrors: 0,
      };
      const all = await listTenantIds();
      const only = options.tenantIds ? new Set(options.tenantIds) : undefined;
      const tenantIds = only ? all.filter((id) => only.has(id)) : all;
      summary.tenants = tenantIds.length;
      const includeGlobal = options.includeGlobal ?? options.tenantIds === undefined;

      let active: Array<string | null> = includeGlobal ? [...tenantIds, null] : [...tenantIds];
      for (let round = 0; round < config.maxBatchesPerTenant && active.length > 0; round += 1) {
        const next: Array<string | null> = [];
        for (const scope of active) {
          try {
            if (await processBatch(scope, clock, summary)) next.push(scope);
          } catch (error) {
            if (scope === null) {
              summary.globalErrors += 1;
              logger.error({ error: sanitizeError(error) }, "outbox global run failed");
            } else {
              summary.tenantErrors += 1;
              logger.error(
                { tenantId: scope, error: sanitizeError(error) },
                "outbox tenant run failed",
              );
            }
          }
        }
        active = next;
      }
      return summary;
    },
  };
}
