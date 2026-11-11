import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Cifrado de secretos en reposo (`Tenant.siteApiKeyEnc`, `revalidateSecretEnc`, `User.totpSecretEnc`):
 * AES-256-GCM con clave maestra de entorno. El AAD (datos autenticados adicionales) ata el texto cifrado
 * a su dueño: con la UUID del tenant como AAD, copiar el valor cifrado de un tenant a la fila de otro
 * hace fallar el descifrado (la etiqueta GCM no coincide).
 *
 * Formato: `v1.<iv>.<texto cifrado>.<etiqueta>`, cada parte en base64url. IV aleatorio de 12 bytes.
 *
 * Rotacion de la clave maestra: se pone la clave nueva primero en la lista (`keys[0]` cifra) y la
 * anterior despues (solo descifra). Se re-cifran los valores (descifrar + cifrar) y, cuando ninguno usa
 * la clave vieja, se la quita del entorno (`DATA_ENCRYPTION_KEY_PREVIOUS`).
 */
const VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class DecryptionError extends Error {
  constructor() {
    // Mensaje fijo: nunca incluye el valor, el AAD ni la clave.
    super("No se pudo descifrar el valor");
    this.name = "DecryptionError";
  }
}

export interface Cipher {
  encrypt(plaintext: string, aad: string): string;
  /** Lanza `DecryptionError` si el formato, la clave o el AAD no coinciden. */
  decrypt(payload: string, aad: string): string;
}

/** Convierte una clave maestra en base64 a bytes. Exige exactamente 32 bytes. */
export function parseEncryptionKey(base64: string): Buffer {
  const key = Buffer.from(base64, "base64");
  if (key.length !== KEY_BYTES || key.toString("base64") !== base64.trim()) {
    throw new Error("La clave de cifrado debe ser de 32 bytes codificados en base64");
  }
  return key;
}

export function createAesGcmCipher(base64Keys: readonly string[]): Cipher {
  if (base64Keys.length === 0) throw new Error("Se necesita al menos una clave de cifrado");
  const keys = base64Keys.map(parseEncryptionKey);
  const [current] = keys as [Buffer, ...Buffer[]];

  return {
    encrypt(plaintext, aad) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", current, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(Buffer.from(aad, "utf8"));
      const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return [
        VERSION,
        iv.toString("base64url"),
        body.toString("base64url"),
        cipher.getAuthTag().toString("base64url"),
      ].join(".");
    },

    decrypt(payload, aad) {
      const parts = payload.split(".");
      if (parts.length !== 4 || parts[0] !== VERSION) throw new DecryptionError();
      const iv = Buffer.from(parts[1]!, "base64url");
      const body = Buffer.from(parts[2]!, "base64url");
      const tag = Buffer.from(parts[3]!, "base64url");
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new DecryptionError();
      for (const key of keys) {
        try {
          const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
          decipher.setAAD(Buffer.from(aad, "utf8"));
          decipher.setAuthTag(tag);
          return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
        } catch {
          // Siguiente clave (rotacion). Si ninguna sirve, se lanza el error generico.
        }
      }
      throw new DecryptionError();
    },
  };
}
