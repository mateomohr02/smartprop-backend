import { createHash, createHmac } from "node:crypto";

/**
 * Protocolo de firma sitio -> API (arquitectura.md, limite 2). El servidor Next de cada sitio firma
 * cada request con su `SITE_API_KEY` y manda cuatro headers; la API verifica. Mismo codigo para firmar
 * (pruebas, y como referencia del cliente de `apps/site`) y para verificar.
 *
 * Cadena firmada (HMAC-SHA256, hex), una linea por campo:
 *   SP-HMAC-V1 \n METODO \n URL (ruta y query tal cual) \n TIMESTAMP \n NONCE \n TENANT_ID \n SHA256(cuerpo)
 *
 * Extension M6-02 (retrocompatible): si el request lleva `x-sp-client-ip` (IP del visitante) y/o
 * `x-sp-user-agent` (user-agent del visitante), la cadena suma DOS lineas al final (`\n IP \n USER_AGENT`,
 * vacia la que falte). Sin ninguno de los dos headers la cadena es la de siempre. Asi un intermediario no
 * puede agregar, quitar ni cambiar la IP sin invalidar la firma. Solo los usa la ingesta de metricas: la API
 * calcula con ellos el hash diario del visitante y NUNCA los guarda ni los loguea.
 */
export const SITE_HEADERS = {
  tenantId: "x-sp-tenant-id",
  timestamp: "x-sp-timestamp",
  nonce: "x-sp-nonce",
  signature: "x-sp-signature",
  /** IP del visitante (solo ingesta de metricas). Va dentro de la firma. */
  clientIp: "x-sp-client-ip",
  /** User-agent del visitante (solo la ruta de busquedas; el beacon lo lleva en el cuerpo). Va dentro de la firma. */
  userAgent: "x-sp-user-agent",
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
  /** Valor del header `x-sp-client-ip`, si el request lo lleva. */
  clientIp?: string | undefined;
  /** Valor del header `x-sp-user-agent`, si el request lo lleva. */
  userAgent?: string | undefined;
}

export function canonicalSiteString(input: SiteSignatureInput): string {
  const bodyHash = createHash("sha256").update(input.body).digest("hex");
  const lines = [
    "SP-HMAC-V1",
    input.method.toUpperCase(),
    input.url,
    String(input.timestamp),
    input.nonce,
    input.tenantId.toLowerCase(),
    bodyHash,
  ];
  // Extension M6-02: la IP y el user-agent del visitante van firmados solo si el request los lleva.
  if (input.clientIp !== undefined || input.userAgent !== undefined) {
    lines.push(input.clientIp ?? "", input.userAgent ?? "");
  }
  return lines.join("\n");
}

/** Firma (hex) de un request del sitio con la `SITE_API_KEY` del tenant. */
export function signSiteRequest(siteApiKey: string, input: SiteSignatureInput): string {
  return createHmac("sha256", siteApiKey).update(canonicalSiteString(input)).digest("hex");
}
