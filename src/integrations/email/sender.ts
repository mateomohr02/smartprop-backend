import type { EmailDomainStatus } from "./domain-status.js";
import { neutralizeVisitorText } from "./sanitize.js";

/**
 * Remitente de los emails de un tenant (L03, D17, RT-09). Funcion pura: decide si el mensaje sale del dominio de la
 * inmobiliaria o del dominio de respaldo de SmartProp.
 *
 * Sale del dominio del tenant SOLO si: el dominio esta verificado, hay direccion remitente y esa direccion pertenece
 * al dominio propio del tenant (`Tenant.domain` o un subdominio). Cualquier otra combinacion usa el respaldo "con el
 * nombre de la inmobiliaria" para no perder avisos de leads (arquitectura.md, "Emails desde el dominio de la
 * inmobiliaria", punto 5).
 */
export interface TenantSender {
  slug: string;
  legalName: string | null;
  domain: string | null;
  emailFromAddress: string | null;
  emailFromName: string | null;
  emailReplyTo: string | null;
  emailDomainStatus: EmailDomainStatus;
}

export interface SenderConfig {
  /** Direccion de SmartProp en un dominio verificado (`EMAIL_FALLBACK_FROM_ADDRESS`). */
  fallbackFromAddress: string;
}

export interface ResolvedSender {
  from: { address: string; name: string };
  replyTo?: string;
  /** `true` si salio del dominio de respaldo de SmartProp. */
  usedFallback: boolean;
}

/** Largo maximo del nombre visible (igual que el CHECK de `Tenant.emailFromName`). */
export const MAX_SENDER_NAME = 120;

/**
 * Nombre visible del remitente: el `emailFromName` que fijo el superadmin o, si no hay, el `slug`. NUNCA `legalName`
 * (lo edita el rol del tenant). Aun asi pasa por el saneamiento (control, bidi, enlaces, angulos), se trunca a 120 y se
 * le quitan comillas y barras: nunca puede hacer fallar el envio.
 */
export function tenantDisplayName(tenant: TenantSender): string {
  const clean = (value: string | null): string =>
    neutralizeVisitorText(value ?? "", { max: MAX_SENDER_NAME })
      .replace(/["\\]/g, "")
      .trim();
  return clean(tenant.emailFromName) || clean(tenant.slug) || "SmartProp";
}

/** Dominio EXACTO: el de la direccion remitente debe ser igual al dominio verificado (sin `www.`), no un sufijo ni un subdominio. */
function belongsToDomain(address: string, domain: string): boolean {
  const host = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  const own = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
  return host === own;
}

export function resolveSender(tenant: TenantSender, config: SenderConfig): ResolvedSender {
  const name = tenantDisplayName(tenant);
  const replyTo = tenant.emailReplyTo ?? undefined;
  if (
    tenant.emailDomainStatus === "verified" &&
    tenant.emailFromAddress &&
    tenant.domain &&
    belongsToDomain(tenant.emailFromAddress, tenant.domain)
  ) {
    return {
      from: { address: tenant.emailFromAddress, name },
      ...(replyTo ? { replyTo } : {}),
      usedFallback: false,
    };
  }
  return {
    from: { address: config.fallbackFromAddress, name },
    ...(replyTo ? { replyTo } : {}),
    usedFallback: true,
  };
}
