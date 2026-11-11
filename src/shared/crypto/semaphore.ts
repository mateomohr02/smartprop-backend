/** La cola del semaforo esta llena: el pedido se rechaza en vez de esperar sin limite. */
export class SemaphoreFullError extends Error {
  constructor() {
    super("La cola del semaforo esta llena");
    this.name = "SemaphoreFullError";
  }
}

export interface SemaphoreStats {
  limit: number;
  maxQueue: number;
  active: number;
  /** Maximo de tareas activas a la vez desde que se creo. */
  peak: number;
  queued: number;
  /** Maximo de tareas en cola a la vez desde que se creo. */
  peakQueued: number;
  /** Pedidos rechazados por cola llena. */
  rejected: number;
}

/**
 * Semaforo asincrono minimo: como mucho `limit` tareas a la vez; el resto espera en orden de llegada (FIFO),
 * hasta `maxQueue` en cola. Mas alla de ese tope `run` rechaza con `SemaphoreFullError`: una rafaga no puede
 * acumular trabajo (y memoria) sin limite. Lo usa el hashing de contrasenas (bcrypt es CPU puro).
 */
export class Semaphore {
  private active = 0;
  private peakActive = 0;
  private peakWaiting = 0;
  private rejectedCount = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    readonly limit: number,
    readonly maxQueue: number = Number.POSITIVE_INFINITY,
  ) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError("El limite del semaforo debe ser un entero positivo");
    }
    if (maxQueue !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxQueue) || maxQueue < 0)) {
      throw new RangeError("El tope de cola del semaforo debe ser un entero no negativo");
    }
  }

  get stats(): SemaphoreStats {
    return {
      limit: this.limit,
      maxQueue: this.maxQueue,
      active: this.active,
      peak: this.peakActive,
      queued: this.waiting.length,
      peakQueued: this.peakWaiting,
      rejected: this.rejectedCount,
    };
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) {
      // El cupo pasa directo al siguiente: `active` no baja ni sube.
      next();
      return;
    }
    this.active -= 1;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.limit) {
      this.active += 1;
      this.peakActive = Math.max(this.peakActive, this.active);
    } else {
      if (this.waiting.length >= this.maxQueue) {
        this.rejectedCount += 1;
        throw new SemaphoreFullError();
      }
      await new Promise<void>((resolve) => {
        this.waiting.push(resolve);
        this.peakWaiting = Math.max(this.peakWaiting, this.waiting.length);
      });
    }
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}
