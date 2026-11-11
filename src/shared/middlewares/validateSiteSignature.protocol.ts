import { createHash, createHmac } from "node:crypto";

/**
 * Protocolo de firma sitio -> API (arquitectura.md, limite 2). El servidor Next de cada sitio firma
 * cada request con su `SITE_API_KEY` y manda cuatro headers; la API verifica. Mismo codigo para firmar
 * (pruebas, y como referencia del cliente de `apps/site`) y para verificar.
 *
 * Cadena firmada (HMAC-SHA256, hex), una linea por campo:
 *   SP-HMAC-V1 \n METODO \n URL (ruta y query tal cual) \n TIMESTAMP \n NONCE \n TENANT_ID \n SHA256(cuerpo)
 */
export const SITE_HEADERS = {
  tenantId: "x-sp-tenant-id",
  timestamp: "x-sp-timestamp",
  nonce: "x-sp-nonce",
  signature: "x-sp-signature",
} as const;

export interface SiteSignatureInput {
  method: string;
  /** Ruta y query exactamente como viajan (`/api/v1/public/listings?page=2`). */
  url: string;
  /** Segundos desde epoch (UTC). */
  timestamp: number;
  /** Valor aleatorio unico por request (16 a 64 caracteres url-safe). */
  nonce: string;
  tenantId: string;
  body: Buffer | string;
}

export function canonicalSiteString(input: SiteSignatureInput): string {
  const bodyHash = createHash("sha256").update(input.body).digest("hex");
  return [
    "SP-HMAC-V1",
    input.method.toUpperCase(),
    input.url,
    String(input.timestamp),
    input.nonce,
    input.tenantId.toLowerCase(),
    bodyHash,
  ].join("\n");
}

/** Firma (hex) de un request del sitio con la `SITE_API_KEY` del tenant. */
export function signSiteRequest(siteApiKey: string, input: SiteSignatureInput): string {
  return createHmac("sha256", siteApiKey).update(canonicalSiteString(input)).digest("hex");
}
