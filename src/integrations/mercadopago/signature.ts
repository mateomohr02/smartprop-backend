import { createHmac, timingSafeEqual } from "node:crypto";
import { buildMercadoPagoSignatureManifest, parseMercadoPagoSignature } from "@smartprop/shared";

/**
 * Firma `x-signature` de los webhooks de Mercado Pago (SEC-03). El diseño de `packages/shared` arma el texto firmado
 * (`id:<data.id>;request-id:<x-request-id>;ts:<ts>;`) y valida el formato; el HMAC-SHA256 lo calcula la API aca.
 */

/** HMAC-SHA256 del texto firmado, hexadecimal en minusculas. */
export function computeMercadoPagoSignature(secret: string, manifest: string): string {
  return createHmac("sha256", secret).update(manifest, "utf8").digest("hex");
}

/** Header `x-signature` valido para el texto y el secreto dados (lo usan los fakes y las pruebas para firmar). */
export function signMercadoPagoWebhook(input: {
  secret: string;
  dataId: string | null;
  requestId: string;
  ts: string;
}): string {
  const manifest = buildMercadoPagoSignatureManifest(input);
  if (manifest === null) throw new Error("datos del webhook invalidos para firmar");
  return `ts=${input.ts},v1=${computeMercadoPagoSignature(input.secret, manifest)}`;
}

export interface VerifyMercadoPagoSignatureInput {
  /** Secretos vigentes (el actual y, durante una rotacion, el anterior). Vacio = nada se acepta. */
  secrets: readonly string[];
  header: string | null | undefined;
  /** `data.id` de la query string (lo que Mercado Pago firma). */
  dataId: string | null | undefined;
  /** Header `x-request-id`. */
  requestId: string | null | undefined;
  /**
   * Frescura del `ts` firmado (SEC-03, anti-repeticion): fuera de `now +- toleranceSeconds` la firma se rechaza aunque el
   * HMAC sea valido. `ts` puede venir en segundos o en milisegundos (Mercado Pago manda milisegundos).
   */
  freshness?: { now: Date; toleranceSeconds: number };
}

/** `true` si el `ts` de la firma esta dentro de la tolerancia respecto de `now` (segundos o milisegundos desde epoch). */
export function isFreshSignatureTimestamp(
  ts: string,
  now: Date,
  toleranceSeconds: number,
): boolean {
  const value = Number(ts);
  if (!Number.isFinite(value)) return false;
  const ms = ts.length >= 13 ? value : value * 1000;
  return Math.abs(now.getTime() - ms) <= toleranceSeconds * 1000;
}

/**
 * Verifica la firma. FALLA CERRADO: cualquier dato ausente, mal formado o con caracteres que permitirian inyectar otros
 * campos al texto firmado, un secreto vacio o una firma distinta es `false`. La comparacion es en tiempo constante.
 */
export function verifyMercadoPagoSignature(input: VerifyMercadoPagoSignatureInput): boolean {
  const parsed = parseMercadoPagoSignature(input.header);
  if (parsed === null) return false;
  const manifest = buildMercadoPagoSignatureManifest({
    dataId: input.dataId,
    requestId: input.requestId,
    ts: parsed.ts,
  });
  if (manifest === null) return false;
  if (
    input.freshness &&
    !isFreshSignatureTimestamp(parsed.ts, input.freshness.now, input.freshness.toleranceSeconds)
  ) {
    return false;
  }
  const received = Buffer.from(parsed.v1, "hex");
  let valid = false;
  // Se recorren TODOS los secretos sin cortar antes: el tiempo no revela cual coincidio.
  for (const secret of input.secrets) {
    if (secret.length === 0) continue;
    const expected = Buffer.from(computeMercadoPagoSignature(secret, manifest), "hex");
    if (expected.length === received.length && timingSafeEqual(expected, received)) valid = true;
  }
  return valid;
}
