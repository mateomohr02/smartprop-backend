/**
 * Semaforo asincrono minimo: como mucho `limit` tareas a la vez; el resto espera en orden de llegada (FIFO).
 * Lo usa el hashing de contrasenas para que una rafaga de logins no sature el proceso (bcrypt es CPU puro).
 */
export class Semaphore {
  private active = 0;
  private peakActive = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError("El limite del semaforo debe ser un entero positivo");
    }
  }

  get stats(): { limit: number; active: number; peak: number; queued: number } {
    return {
      limit: this.limit,
      active: this.active,
      peak: this.peakActive,
      queued: this.waiting.length,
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
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}
