import { createHash, createHmac } from "node:crypto";

/**
 * Protocolo de firma sitio -> API (arquitectura.md, limite 2). El servidor Next de cada sitio firma
 * cada request con su `SITE_API_KEY` y manda cuatro headers; la API verifica. Mismo codigo para firmar
 * (pruebas, y como referencia del cliente de `apps/site`) y para verificar.
 *
 * Cadena firmada (HMAC-SHA256, hex), una linea por campo:
 *   SP-HMAC-V1 \n METODO \n URL (ruta y query tal cual) \n TIMESTAMP \n NONCE \n TENANT_ID \n SHA256(cuerpo)
 *
 * IP del visitante (M5-02, decision del 2026-11-14): el sitio puede mandar un quinto header opcional,
 * `x-sp-client-ip`, que entra en la firma SOLO si esta presente (linea final `client-ip:<ip>`). Sin el, la
 * cadena es la de siempre (los sitios que no lo mandan siguen firmando igual). Con el, quitarlo, agregarlo o
 * cambiarlo invalida la firma: nadie sin la clave del tenant puede falsearla. La API la usa solo en memoria
 * (rate limit del formulario y hash diario de la ingesta de metricas); nunca la guarda ni la loguea.
 *
 * User-agent del visitante (M6-02): `x-sp-user-agent`, igual: entra en la firma SOLO si esta presente (linea
 * `user-agent:<ua>`, despues de la IP). Lo usa solo `POST /public/searches`; el beacon lleva el suyo en el cuerpo.
 */
export const SITE_HEADERS = {
  tenantId: "x-sp-tenant-id",
  timestamp: "x-sp-timestamp",
  nonce: "x-sp-nonce",
  signature: "x-sp-signature",
  /** Opcional: IP del visitante (v4 o v6) tal como la vio el servidor del sitio. */
  clientIp: "x-sp-client-ip",
  /** Opcional (solo `/public/searches`): user-agent del visitante. Va dentro de la firma si esta. */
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
  /** IP del visitante, si el sitio la manda (header `x-sp-client-ip`); entra en la firma solo si esta. */
  clientIp?: string | undefined;
  /** User-agent del visitante (header `x-sp-user-agent`); entra en la firma solo si esta. */
  userAgent?: string | undefined;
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
    ...(input.clientIp === undefined ? [] : [`client-ip:${input.clientIp.toLowerCase()}`]),
    ...(input.userAgent === undefined ? [] : [`user-agent:${input.userAgent}`]),
  ].join("\n");
}

/** Firma (hex) de un request del sitio con la `SITE_API_KEY` del tenant. */
export function signSiteRequest(siteApiKey: string, input: SiteSignatureInput): string {
  return createHmac("sha256", siteApiKey).update(canonicalSiteString(input)).digest("hex");
}
