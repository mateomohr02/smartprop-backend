import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { Semaphore } from "./semaphore.js";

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

let gate = new Semaphore(DEFAULT_PASSWORD_HASH_CONCURRENCY);

/** Fija el maximo de hashes/comparaciones bcrypt simultaneas (M4). Lo llama el arranque con la configuracion. */
export function configurePasswordHashing(options: { maxConcurrency: number }): void {
  gate = new Semaphore(options.maxConcurrency);
}

/** Estado del semaforo de bcrypt (para pruebas y metricas). */
export function getPasswordHashingStats(): Semaphore["stats"] {
  return gate.stats;
}

export function hashPassword(password: string, cost = BCRYPT_COST): Promise<string> {
  if (exceedsPasswordBytes(password)) return Promise.reject(new PasswordTooLongError());
  return gate.run(() => bcrypt.hash(password, cost));
}

/**
 * Compara contra un hash. Un hash malformado (p. ej. un valor de siembra) es `false`, nunca una
 * excepcion: el llamador responde el mismo error generico. Una contrasena de mas de 72 bytes nunca pudo
 * crearse (se rechaza al fijarla), asi que no coincide con ningun hash.
 */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (exceedsPasswordBytes(password)) return false;
  try {
    return await gate.run(() => bcrypt.compare(password, hash));
  } catch {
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
  dummyHash ??= hashPassword(randomBytes(24).toString("base64url"), cost);
  return dummyHash;
}

/** Calcula el hash ficticio ahora. Llamar una vez al arrancar, antes de escuchar. */
export async function warmUpPasswordHashing(cost = BCRYPT_COST): Promise<void> {
  await getDummyPasswordHash(cost);
}
