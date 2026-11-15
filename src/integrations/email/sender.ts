import type { EmailDomainStatus } from "./domain-status.js";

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

/** Nombre visible de la inmobiliaria: el definido en el onboarding, o la razon social, o el slug. */
export function tenantDisplayName(tenant: TenantSender): string {
  /* eslint-disable no-control-regex */
  const clean = (value: string | null): string =>
    (value ?? "").replace(/[\u0000-\u001f\u007f<>"\\]/g, "").trim();
  /* eslint-enable no-control-regex */
  return clean(tenant.emailFromName) || clean(tenant.legalName) || clean(tenant.slug);
}

function belongsToDomain(address: string, domain: string): boolean {
  const host = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
  const own = domain.trim().toLowerCase();
  return host === own || host.endsWith(`.${own}`);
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
