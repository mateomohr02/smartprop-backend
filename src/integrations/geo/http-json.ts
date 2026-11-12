import { GeoSourceError } from "./geo-source.js";

export interface HttpJsonOptions {
  /** Intentos totales por pedido (1 = sin reintento). Por defecto 3. */
  maxAttempts?: number;
  /** Espera base entre intentos; se duplica en cada reintento. Por defecto 250 ms. */
  baseDelayMs?: number;
  /** Tiempo maximo de cada intento. Por defecto 15 s. */
  timeoutMs?: number;
  /** Espera inyectable (las pruebas la anulan). */
  sleep?: (ms: number) => Promise<void>;
  /** `fetch` inyectable (por defecto el global). */
  fetchImpl?: typeof fetch;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** 5xx y 429 son transitorios; el resto de los 4xx no se reintenta. */
const isRetryableStatus = (status: number): boolean => status >= 500 || status === 429;

/**
 * GET JSON con timeout y reintento ACOTADO (backoff exponencial) ante 5xx, 429, timeouts y cortes de
 * red. Los 4xx fallan de inmediato. Nunca incluye el cuerpo de la respuesta en el error.
 */
export async function getJson(url: URL, options: HttpJsonOptions = {}): Promise<unknown> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = options.baseDelayMs ?? 250;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const sleep = options.sleep ?? defaultSleep;
  const doFetch = options.fetchImpl ?? fetch;
  let lastFailure = "sin respuesta";
  let lastStatus: number | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await doFetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        try {
          return await response.json();
        } catch {
          throw new GeoSourceError("invalid_shape", `respuesta no JSON de ${url.pathname}`);
        }
      }
      lastStatus = response.status;
      lastFailure = `HTTP ${response.status}`;
      if (!isRetryableStatus(response.status)) {
        throw new GeoSourceError(
          "http_error",
          `${url.pathname} respondio HTTP ${response.status}`,
          response.status,
        );
      }
    } catch (error) {
      if (error instanceof GeoSourceError) throw error;
      lastFailure = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "red";
    }
    if (attempt < maxAttempts) await sleep(baseDelayMs * 2 ** (attempt - 1));
  }
  throw new GeoSourceError(
    "unavailable",
    `${url.pathname} no disponible tras ${maxAttempts} intentos (${lastFailure})`,
    lastStatus,
  );
}
