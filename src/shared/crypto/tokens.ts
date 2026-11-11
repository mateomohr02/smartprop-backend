import { createHash, randomBytes } from "node:crypto";

/**
 * Tokens opacos de un solo uso o de sesion (refresh, invitacion, recuperacion de contrasena): 32 bytes
 * aleatorios (256 bits) en base64url. En la base se guarda SOLO el hash SHA-256: con esa entropia no
 * hace falta un hash lento ni sal (no hay diccionario que recorrer) y permite buscar por igualdad
 * exacta en las funciones de D20.
 */
export function generateOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * AAD con el que se cifra `User.totpSecretEnc`. Es el id del usuario en minusculas: el superadmin NO
 * tiene tenant (no sirve la UUID del tenant) y atar el secreto a su dueno impide copiarlo de una fila a
 * otra. Se calcula igual al cifrar y al descifrar.
 */
export function totpAad(userId: string): string {
  return userId.toLowerCase();
}
