import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import type { ErrorCode } from "@smartprop/shared";
import { AppError } from "../errors/AppError.js";
import { Semaphore, SemaphoreFullError, type SemaphoreStats } from "./semaphore.js";

/** Costo de bcrypt (SEC-07 / T7: >= 12). */
export const BCRYPT_COST = 12;

/**
 * bcrypt solo mira los primeros 72 bytes de la contrasena: el resto se ignora en silencio (dos contrasenas
 * largas que comparten el prefijo serian la misma). Se RECHAZA lo que excede, en bytes UTF-8 (un caracter
 * puede ocupar hasta 4). Es la opcion mas simple que no cambia el formato de los hashes existentes.
 */
export const PASSWORD_MAX_BYTES = 72;

export function exceedsPasswordBytes(password: string): boolean {
  return Buffer.byteLength(password, "utf8") > PASSWORD_MAX_BYTES;
}

export class PasswordTooLongError extends Error {
  constructor() {
    super(`La contrasena no puede superar ${PASSWORD_MAX_BYTES} bytes (UTF-8)`);
    this.name = "PasswordTooLongError";
  }
}

/** Tareas de bcrypt simultaneas por proceso (configurable con `configurePasswordHashing`). */
export const DEFAULT_PASSWORD_HASH_CONCURRENCY = 4;

/** Pedidos de bcrypt que pueden esperar turno por proceso; el siguiente se rechaza (429). */
export const DEFAULT_PASSWORD_HASH_MAX_QUEUE = 64;

/** Estimacion gruesa de lo que tarda un hash a costo 12 (ms), para sugerir el `Retry-After`. */
const APPROX_HASH_MS = 300;
const MAX_RETRY_AFTER_SECONDS = 10;

/**
 * El proceso esta saturado de trabajo de bcrypt: la cola de espera esta llena. 429 `RATE_LIMITED` con
 * `Retry-After`; no depende de la cuenta consultada, asi que no revela nada. Los pedidos que ya estaban
 * en cola siguen su curso.
 */
export class PasswordHashingBusyError extends AppError {
  readonly code: ErrorCode = "RATE_LIMITED";
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super("El servidor esta ocupado. Intente de nuevo en unos segundos.", 429);
    this.name = "PasswordHashingBusyError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

let gate = new Semaphore(DEFAULT_PASSWORD_HASH_CONCURRENCY, DEFAULT_PASSWORD_HASH_MAX_QUEUE);

/**
 * Fija el maximo de hashes/comparaciones bcrypt simultaneas (M4) y el tope de la cola de espera. Lo llama
 * el arranque con la configuracion. Reemplaza el semaforo (y reinicia sus contadores).
 */
export function configurePasswordHashing(options: {
  maxConcurrency: number;
  maxQueue?: number;
}): void {
  gate = new Semaphore(options.maxConcurrency, options.maxQueue ?? DEFAULT_PASSWORD_HASH_MAX_QUEUE);
}

/** Pasa la tarea por el semaforo; cola llena -> `PasswordHashingBusyError`. */
async function throughGate<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await gate.run(task);
  } catch (error) {
    if (error instanceof SemaphoreFullError) {
      const waves = Math.ceil((gate.stats.queued * APPROX_HASH_MS) / gate.limit / 1000);
      throw new PasswordHashingBusyError(Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, waves)));
    }
    throw error;
  }
}

/** Estado del semaforo de bcrypt (para pruebas y metricas). */
export function getPasswordHashingStats(): SemaphoreStats {
  return gate.stats;
}

export function hashPassword(password: string, cost = BCRYPT_COST): Promise<string> {
  if (exceedsPasswordBytes(password)) return Promise.reject(new PasswordTooLongError());
  return throughGate(() => bcrypt.hash(password, cost));
}

/**
 * Compara contra un hash. Un hash malformado (p. ej. un valor de siembra) es `false`, nunca una
 * excepcion: el llamador responde el mismo error generico. Una contrasena de mas de 72 bytes nunca pudo
 * crearse (se rechaza al fijarla), asi que no coincide con ningun hash.
 */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (exceedsPasswordBytes(password)) return false;
  try {
    return await throughGate(() => bcrypt.compare(password, hash));
  } catch (error) {
    // La saturacion NO es "contrasena incorrecta": se propaga para responder 429 y que reintente.
    if (error instanceof PasswordHashingBusyError) throw error;
    return false;
  }
}

let dummyHash: Promise<string> | undefined;

/**
 * Hash ficticio del MISMO costo que los reales, con una contrasena aleatoria que nadie conoce. Cuando
 * el email no existe se compara igual contra este hash: el tiempo de respuesta no delata si la cuenta
 * existe (D20 ampliada, SEC-14). Se calcula una vez por proceso; el arranque lo calienta (`warmUp`) para
 * que el primer login de una cuenta inexistente no pague el calculo.
 */
export function getDummyPasswordHash(cost = BCRYPT_COST): Promise<string> {
  if (!dummyHash) {
    const pending = hashPassword(randomBytes(24).toString("base64url"), cost);
    dummyHash = pending;
    // Si fallo (p. ej. cola llena), no se recuerda el rechazo: el proximo intento lo vuelve a calcular.
    pending.catch(() => {
      if (dummyHash === pending) dummyHash = undefined;
    });
  }
  return dummyHash;
}

/** Solo pruebas: olvida el hash ficticio calculado para que el siguiente se vuelva a calcular. */
export function resetDummyPasswordHash(): void {
  dummyHash = undefined;
}

/** Calcula el hash ficticio ahora. Llamar una vez al arrancar, antes de escuchar. */
export async function warmUpPasswordHashing(cost = BCRYPT_COST): Promise<void> {
  await getDummyPasswordHash(cost);
}
