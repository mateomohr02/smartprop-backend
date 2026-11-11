import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createAesGcmCipher, DecryptionError, parseEncryptionKey } from "./aes-gcm.js";

const key = (): string => randomBytes(32).toString("base64");
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

describe("AES-256-GCM con la UUID del tenant como AAD", () => {
  it("descifra lo que cifra y no deja el texto en claro", () => {
    const cipher = createAesGcmCipher([key()]);
    const payload = cipher.encrypt("clave-secreta-del-sitio", TENANT_A);
    expect(payload).not.toContain("clave-secreta-del-sitio");
    expect(payload.startsWith("v1.")).toBe(true);
    expect(cipher.decrypt(payload, TENANT_A)).toBe("clave-secreta-del-sitio");
  });

  it("el IV es aleatorio: el mismo texto cifra distinto cada vez", () => {
    const cipher = createAesGcmCipher([key()]);
    expect(cipher.encrypt("x", TENANT_A)).not.toBe(cipher.encrypt("x", TENANT_A));
  });

  it("el valor cifrado para el tenant A no se descifra con el AAD del tenant B", () => {
    const cipher = createAesGcmCipher([key()]);
    const payload = cipher.encrypt("secreto-de-A", TENANT_A);
    expect(() => cipher.decrypt(payload, TENANT_B)).toThrow(DecryptionError);
  });

  it("detecta texto, IV o etiqueta alterados y formatos invalidos", () => {
    const cipher = createAesGcmCipher([key()]);
    const [v, iv, body, tag] = cipher.encrypt("secreto", TENANT_A).split(".") as [
      string,
      string,
      string,
      string,
    ];
    const flip = (part: string): string => (part[0] === "A" ? "B" : "A") + part.slice(1);
    for (const broken of [
      [v, iv, flip(body), tag],
      [v, flip(iv), body, tag],
      [v, iv, body, flip(tag)],
      ["v2", iv, body, tag],
      [v, iv, body],
    ]) {
      expect(() => cipher.decrypt(broken.join("."), TENANT_A)).toThrow(DecryptionError);
    }
    expect(() => cipher.decrypt("", TENANT_A)).toThrow(DecryptionError);
    expect(() => cipher.decrypt("enc:site-key-a", TENANT_A)).toThrow(DecryptionError);
  });

  it("el error de descifrado no contiene el valor ni el AAD", () => {
    const cipher = createAesGcmCipher([key()]);
    try {
      cipher.decrypt("v1.aaaa.bbbb.cccc", TENANT_A);
      expect.unreachable();
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(TENANT_A);
    }
  });

  it("rotacion: cifra con la clave nueva y sigue descifrando lo cifrado con la anterior", () => {
    const oldKey = key();
    const newKey = key();
    const legacy = createAesGcmCipher([oldKey]).encrypt("viejo", TENANT_A);
    const rotated = createAesGcmCipher([newKey, oldKey]);
    expect(rotated.decrypt(legacy, TENANT_A)).toBe("viejo");
    const fresh = rotated.encrypt("nuevo", TENANT_A);
    expect(createAesGcmCipher([newKey]).decrypt(fresh, TENANT_A)).toBe("nuevo");
    // Sin la clave anterior ya no se puede descifrar lo viejo.
    expect(() => createAesGcmCipher([newKey]).decrypt(legacy, TENANT_A)).toThrow(DecryptionError);
  });

  it("exige claves de exactamente 32 bytes en base64", () => {
    expect(() => createAesGcmCipher([])).toThrow();
    expect(() => parseEncryptionKey(randomBytes(16).toString("base64"))).toThrow();
    expect(() => parseEncryptionKey("no es base64 !!")).toThrow();
    expect(parseEncryptionKey(key())).toHaveLength(32);
  });
});
