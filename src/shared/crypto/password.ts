import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";

/** Costo de bcrypt (SEC-07 / T7: >= 12). */
export const BCRYPT_COST = 12;

export function hashPassword(password: string, cost = BCRYPT_COST): Promise<string> {
  return bcrypt.hash(password, cost);
}

/**
 * Compara contra un hash. Un hash malformado (p. ej. un valor de siembra) es `false`, nunca una
 * excepcion: el llamador responde el mismo error generico.
 */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  try {
    return await bcrypt.compare(password, hash);
  } catch {
    return false;
  }
}

let dummyHash: Promise<string> | undefined;

/**
 * Hash ficticio del MISMO costo que los reales, con una contrasena aleatoria que nadie conoce. Cuando
 * el email no existe se compara igual contra este hash: el tiempo de respuesta no delata si la cuenta
 * existe (D20 ampliada, SEC-14). Se calcula una vez por proceso.
 */
export function getDummyPasswordHash(cost = BCRYPT_COST): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(24).toString("base64url"), cost);
  return dummyHash;
}
