import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";

/** Utilidades de prueba para firmar `id_token` como lo haria Google (solo pruebas: la clave se genera al vuelo). */
export interface TestKeyPair {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
  jwk: Record<string, unknown>;
}

export function makeKeyPair(kid = "test-kid-1"): TestKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    kid,
    privateKey,
    publicKey,
    jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" },
  };
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

export function signToken(
  claims: Record<string, unknown>,
  key: TestKeyPair,
  header: Record<string, unknown> = {},
): string {
  const input = `${b64({ alg: "RS256", typ: "JWT", kid: key.kid, ...header })}.${b64(claims)}`;
  const signature = createSign("RSA-SHA256").update(input).sign(key.privateKey);
  return `${input}.${signature.toString("base64url")}`;
}

export const TEST_CLIENT_ID = "client-id-de-prueba.apps.googleusercontent.fake";
export const TEST_ISSUER = "https://accounts.google.com";

/** Claims validos de un `id_token` (la prueba cambia lo que quiere romper). */
export function validClaims(
  nowSeconds: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    iss: TEST_ISSUER,
    aud: TEST_CLIENT_ID,
    azp: TEST_CLIENT_ID,
    sub: "google-sub-1234567890",
    email: "ana@example.com",
    email_verified: true,
    nonce: "nonce-de-prueba",
    iat: nowSeconds,
    exp: nowSeconds + 3600,
    ...overrides,
  };
}
