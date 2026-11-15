import { utcDayKey, type DayKey } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { createMetricRejectionRepository } from "../../db/repositories/metric-rejection.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { sanitizeError } from "../../shared/outbox/index.js";
import { withTenantContext } from "../../shared/tenancy/index.js";

/**
 * Rechazos del FORMULARIO de leads (L03) en `MetricRejection` (M6-03; lo dejo anotado M5-02): el honeypot, Turnstile
 * invalido y los limites de velocidad por visitante y por contacto. Sin ningun dato del visitante: solo tenant, dia UTC y
 * motivo. Se cuentan igual que los de la ingesta para calibrar los filtros anti-bots (D3).
 *
 * PEDIDO para contracts: llevar estos motivos a `METRIC_REJECTION_REASONS` de `packages/shared`. Mientras tanto la base
 * los admite (migracion 023, sin numero de capa) y `GET /metrics/rejections` los omite.
 */
export const LEAD_REJECTION_REASONS = [
  "lead_honeypot",
  "lead_turnstile",
  "lead_rate_limited",
] as const;
export type LeadRejectionReason = (typeof LEAD_REJECTION_REASONS)[number];

/** Lo que los guardas del formulario necesitan: contar un rechazo (nunca falla ni espera). */
export interface RejectionSink {
  record(tenantId: string, reason: LeadRejectionReason): void;
}

export interface RejectionRecorder extends RejectionSink {
  /** Escribe lo acumulado (una transaccion por tenant). Las pruebas lo llaman de forma explicita. */
  flush(): Promise<void>;
  /** Detiene el temporizador de descarga. */
  stop(): void;
}

export interface RejectionRecorderDeps {
  sequelize: Sequelize;
  clock: Clock;
  logger?: RunnerLogger;
  /** Cada cuanto se descarga lo acumulado. */
  flushIntervalMs?: number;
}

/** Claves distintas que se acumulan antes de descartar (acota la memoria bajo un ataque). */
const MAX_BUFFERED_KEYS = 10_000;
/** Descargas fallidas seguidas tras las que se abandona un conteo (un tenant borrado no se reintenta para siempre). */
const MAX_FLUSH_FAILURES = 5;

interface Pending {
  count: number;
  failures: number;
}

/**
 * Acumulador en memoria con descarga periodica. Por que no se escribe en la transaccion del request: un rechazo por
 * velocidad responde 429 y esa transaccion termina en ROLLBACK (la del tenant se confirma solo con status < 400), asi que
 * el contador se perderia justo en el caso que interesa; y abrir otro contexto de tenant dentro del request esta
 * prohibido (un tenant por transaccion). El temporizador nace al registrar las rutas (fuera de todo request) y escribe
 * con `withTenantContext`, una transaccion por tenant. Es mejor esfuerzo (como el resto de las metricas): lo acumulado
 * se pierde si el proceso cae antes de descargar, y un fallo de la base devuelve los conteos al buffer para reintentar.
 */
export function createRejectionRecorder(deps: RejectionRecorderDeps): RejectionRecorder {
  const { sequelize, clock, logger } = deps;
  const repository = createMetricRejectionRepository(sequelize);
  let buffer = new Map<string, Pending>();
  let flushing: Promise<void> = Promise.resolve();

  const keyOf = (tenantId: string, day: DayKey, reason: LeadRejectionReason): string =>
    `${tenantId}|${day}|${reason}`;

  async function doFlush(): Promise<void> {
    if (buffer.size === 0) return;
    const taken = buffer;
    buffer = new Map();
    const byTenant = new Map<string, Array<{ day: DayKey; reason: string; count: number }>>();
    const failuresOf = new Map<string, number>();
    for (const [key, pending] of taken) {
      const [tenantId, day, reason] = key.split("|") as [string, DayKey, string];
      byTenant.set(tenantId, [
        ...(byTenant.get(tenantId) ?? []),
        { day, reason, count: pending.count },
      ]);
      failuresOf.set(key, pending.failures);
    }
    for (const [tenantId, rows] of byTenant) {
      try {
        await withTenantContext(sequelize, tenantId, async () => {
          for (const row of rows) await repository.add(tenantId, row.day, row.reason, row.count);
        });
      } catch (error) {
        logger?.error({ error: sanitizeError(error) }, "metric rejections flush failed");
        for (const row of rows) {
          const key = `${tenantId}|${row.day}|${row.reason}`;
          const failures = (failuresOf.get(key) ?? 0) + 1;
          if (failures >= MAX_FLUSH_FAILURES) continue; // se abandona: no se reintenta para siempre
          if (buffer.has(key) || buffer.size < MAX_BUFFERED_KEYS) {
            const current = buffer.get(key);
            // Si mientras tanto llego otro conteo de la misma clave, se conserva el MAYOR numero de fallos.
            buffer.set(key, {
              count: (current?.count ?? 0) + row.count,
              failures: Math.max(current?.failures ?? 0, failures),
            });
          }
        }
      }
    }
  }

  const timer = setInterval(() => {
    flushing = flushing.then(doFlush).catch(() => undefined);
  }, deps.flushIntervalMs ?? 5_000);
  timer.unref();

  return {
    record(tenantId, reason) {
      const key = keyOf(tenantId, utcDayKey(clock.now()), reason);
      const current = buffer.get(key);
      if (!current && buffer.size >= MAX_BUFFERED_KEYS) return;
      buffer.set(key, { count: (current?.count ?? 0) + 1, failures: current?.failures ?? 0 });
    },
    flush() {
      flushing = flushing.then(doFlush).catch(() => undefined);
      return flushing;
    },
    stop() {
      clearInterval(timer);
    },
  };
}
