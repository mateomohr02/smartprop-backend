export interface BackoffOptions {
  /** Espera tras el primer fallo (ms). */
  baseMs: number;
  /** Tope de la espera (ms). */
  maxMs: number;
  /** Fuente de aleatoriedad en [0, 1): inyectable para pruebas deterministas. */
  jitter?: () => number;
}

/**
 * Espera antes del reintento numero `attempt` (1 = tras el primer fallo): exponencial con tope y
 * "equal jitter" (mitad fija, mitad aleatoria) para que los reintentos de muchos jobs no se sincronicen.
 * Resultado en [exp/2, exp), con exp = min(maxMs, baseMs * 2^(attempt-1)).
 */
export function computeBackoffMs(attempt: number, options: BackoffOptions): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError("attempt debe ser >= 1");
  const { baseMs, maxMs } = options;
  if (baseMs <= 0 || maxMs < baseMs) throw new RangeError("backoff invalido: 0 < baseMs <= maxMs");
  const jitter = options.jitter ?? Math.random;
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.min(attempt - 1, 30));
  const unit = Math.min(Math.max(jitter(), 0), 0.999999);
  return Math.floor(exponential / 2 + unit * (exponential / 2));
}
