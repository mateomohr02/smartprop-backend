import type { OutboxJobType } from "@smartprop/shared";
import type { Clock } from "../clock/index.js";

/** Lo que recibe un handler: el job ya reclamado. Solo IDs; el handler lee los datos que necesite. */
export interface JobContext {
  readonly id: string;
  readonly type: OutboxJobType;
  readonly tenantId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  /**
   * Clave de idempotencia del job. El handler DEBE pasarla al proveedor externo (p. ej. `Idempotency-Key`
   * de Resend) o dedupear con ella: si el proceso cae despues del efecto y antes de marcar `done`, el job
   * se reintenta y la clave evita el duplicado.
   */
  readonly idempotencyKey: string;
  /** Numero de intento (1 = primera ejecucion). */
  readonly attempt: number;
  readonly clock: Clock;
  /** Se cancela cuando vence la reserva del job: el handler deberia dejar de trabajar. */
  readonly signal: AbortSignal;
}

/**
 * Ejecuta el efecto externo. Corre FUERA de toda transaccion (no retiene la fila ni una conexion). Si
 * necesita la base, abre su propio `withTenantContext(job.tenantId)`. Lanzar = fallo del intento.
 */
export type JobHandler = (job: JobContext) => Promise<void>;

/** Handlers por tipo de job. Los reales (email, revalidate, admin_alert) los registran los hitos que los implementan. */
export class HandlerRegistry {
  private readonly handlers = new Map<OutboxJobType, JobHandler>();

  register(type: OutboxJobType, handler: JobHandler): this {
    if (this.handlers.has(type)) throw new Error(`Ya hay un handler registrado para ${type}`);
    this.handlers.set(type, handler);
    return this;
  }

  get(type: OutboxJobType): JobHandler | undefined {
    return this.handlers.get(type);
  }

  has(type: OutboxJobType): boolean {
    return this.handlers.has(type);
  }
}
