import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * TOTP (RFC 6238) con HMAC-SHA1, 6 digitos y paso de 30 s: lo que entienden Google Authenticator,
 * Authy y 1Password. Implementado con `node:crypto` (sin dependencias nuevas) y verificado con los
 * vectores de prueba del RFC.
 */
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Decodifica base32 (RFC 4648) sin relleno; ignora espacios y mayusculas/minusculas. Lanza si es invalido. */
export function decodeBase32(text: string): Buffer {
  const clean = text.replace(/[\s=]/g, "").toUpperCase();
  if (clean.length === 0) throw new Error("secreto TOTP vacio");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error("secreto TOTP invalido");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

export function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Numero de paso (contador) que corresponde a un instante. */
export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

/** Codigo de 6 digitos para un paso dado. */
export function totpCode(secret: Buffer, step: number, digits = TOTP_DIGITS): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", secret).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    (digest[offset + 1]! << 16) |
    (digest[offset + 2]! << 8) |
    digest[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/**
 * Busca el paso al que corresponde `code` entre `step - window` y `step + window` (la ventana minima
 * es 1: tolera medio minuto de desfase del reloj del telefono). Devuelve ese paso o `null`. Compara en
 * tiempo constante y recorre siempre toda la ventana.
 */
export function matchTotp(secret: Buffer, code: string, nowMs: number, window = 1): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const given = Buffer.from(code, "utf8");
  const current = totpStep(nowMs);
  let matched: number | null = null;
  for (let step = current - window; step <= current + window; step += 1) {
    const expected = Buffer.from(totpCode(secret, step), "utf8");
    if (timingSafeEqual(given, expected) && matched === null) matched = step;
  }
  return matched;
}
