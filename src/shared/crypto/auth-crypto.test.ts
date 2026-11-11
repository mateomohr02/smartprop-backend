import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createAesGcmCipher, DecryptionError } from "./aes-gcm.js";
import { BCRYPT_COST, getDummyPasswordHash, hashPassword, verifyPassword } from "./password.js";
import { generateOpaqueToken, hashToken, totpAad } from "./tokens.js";
import { decodeBase32, encodeBase32, matchTotp, totpCode, totpStep } from "./totp.js";

describe("TOTP (RFC 6238)", () => {
  const secret = Buffer.from("12345678901234567890", "ascii");

  it("coincide con los vectores del RFC (SHA-1, 8 digitos)", () => {
    const vectors: Array<[number, string]> = [
      [59, "94287082"],
      [1111111109, "07081804"],
      [1111111111, "14050471"],
      [1234567890, "89005924"],
      [2000000000, "69279037"],
      [20000000000, "65353130"],
    ];
    for (const [seconds, expected] of vectors) {
      expect(totpCode(secret, Math.floor(seconds / 30), 8), String(seconds)).toBe(expected);
      // Los de 6 digitos son los ultimos 6.
      expect(totpCode(secret, Math.floor(seconds / 30)), String(seconds)).toBe(expected.slice(2));
    }
  });

  it("base32: ida y vuelta, minusculas, espacios y relleno", () => {
    const encoded = encodeBase32(secret);
    expect(encoded).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(decodeBase32(encoded).equals(secret)).toBe(true);
    expect(decodeBase32("gezd gnbv gy3t qojq gezd gnbv gy3t qojq==").equals(secret)).toBe(true);
    expect(() => decodeBase32("")).toThrow();
    expect(() => decodeBase32("ABC1")).toThrow(); // 1 no esta en el alfabeto
  });

  it("matchTotp: acepta el paso actual y +-1; rechaza +-2, formato invalido y codigos erroneos", () => {
    const now = 1_700_000_000_000;
    const step = totpStep(now);
    expect(matchTotp(secret, totpCode(secret, step), now)).toBe(step);
    expect(matchTotp(secret, totpCode(secret, step - 1), now)).toBe(step - 1);
    expect(matchTotp(secret, totpCode(secret, step + 1), now)).toBe(step + 1);
    expect(matchTotp(secret, totpCode(secret, step - 2), now)).toBeNull();
    expect(matchTotp(secret, totpCode(secret, step + 2), now)).toBeNull();
    // Ventana 2 (solo si se configura) acepta +-2.
    expect(matchTotp(secret, totpCode(secret, step - 2), now, 2)).toBe(step - 2);
    for (const bad of ["", "12345", "1234567", "12345a", " 12345", "000000x"]) {
      expect(matchTotp(secret, bad, now), bad).toBeNull();
    }
    const wrong = totpCode(secret, step) === "000000" ? "000001" : "000000";
    expect(matchTotp(secret, wrong, now)).toBeNull();
  });
});

describe("tokens opacos", () => {
  it("son aleatorios de 256 bits en base64url y se guardan solo como hash SHA-256", () => {
    const a = generateOpaqueToken();
    const b = generateOpaqueToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(hashToken(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(a)).toBe(hashToken(a));
    expect(hashToken(a)).not.toBe(hashToken(b));
    expect(hashToken(a)).not.toContain(a);
  });
});

describe("AAD del secreto TOTP", () => {
  const cipher = createAesGcmCipher([Buffer.alloc(32, 7).toString("base64")]);
  const userId = randomUUID().toUpperCase();

  it("es el userId en minusculas, el mismo al cifrar y al descifrar", () => {
    expect(totpAad(userId)).toBe(userId.toLowerCase());
    const sealed = cipher.encrypt("GEZDGNBVGY3TQOJQ", totpAad(userId));
    // Da igual con que mayusculas llegue el id: el AAD se normaliza.
    expect(cipher.decrypt(sealed, totpAad(userId.toLowerCase()))).toBe("GEZDGNBVGY3TQOJQ");
  });

  it("el secreto de un superadmin no se puede descifrar con el AAD de otro usuario ni de un tenant", () => {
    const sealed = cipher.encrypt("GEZDGNBVGY3TQOJQ", totpAad(userId));
    expect(() => cipher.decrypt(sealed, totpAad(randomUUID()))).toThrow(DecryptionError);
    expect(() => cipher.decrypt(sealed, randomUUID())).toThrow(DecryptionError); // uuid de un tenant
    expect(() => cipher.decrypt(sealed, "")).toThrow(DecryptionError);
  });
});

describe("contrasenas (bcrypt)", () => {
  it("el costo por defecto es >= 12 y los hashes lo llevan", async () => {
    expect(BCRYPT_COST).toBeGreaterThanOrEqual(12);
    const hash = await hashPassword("una-clave-larga-123", BCRYPT_COST);
    expect(hash).toMatch(/^\$2[aby]\$12\$/);
    expect(await verifyPassword("una-clave-larga-123", hash)).toBe(true);
    expect(await verifyPassword("otra", hash)).toBe(false);
  });

  it("un hash malformado es false, nunca una excepcion", async () => {
    for (const bad of ["", "hash-de-prueba-a", "$2a$12$corto", "x".repeat(60)]) {
      expect(await verifyPassword("x", bad), bad).toBe(false);
    }
  });

  it("el hash ficticio tiene el mismo costo y nunca coincide con una clave", async () => {
    const dummy = await getDummyPasswordHash();
    expect(dummy).toMatch(/^\$2[aby]\$12\$/);
    expect(await getDummyPasswordHash()).toBe(dummy); // una vez por proceso
    expect(await verifyPassword("cualquier-cosa", dummy)).toBe(false);
  });
});
