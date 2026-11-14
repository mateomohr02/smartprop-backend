/**
 * Capa 6 de D3 (L05): dominios de referrer bloqueados (spam de analitica: visitas falsas que solo buscan que el
 * dueño del sitio abra su dominio). Es DATO, no regla: se amplia sin tocar la logica. Coincide el host exacto o
 * cualquier subdominio. Un referrer bloqueado descarta el evento (se cuenta como `spam_referrer`).
 */
export const SPAM_REFERRER_DOMAINS: readonly string[] = [
  "semalt.com",
  "buttons-for-website.com",
  "buttons-for-your-website.com",
  "darodar.com",
  "ilovevitaly.com",
  "priceg.com",
  "savetubevideo.com",
  "kambasoft.com",
  "best-seo-offer.com",
  "best-seo-solution.com",
  "free-share-buttons.com",
  "floating-share-buttons.com",
  "social-buttons.com",
  "webmonetizer.net",
  "trafficmonetize.org",
  "trafficmonetizer.org",
  "get-free-traffic-now.com",
  "event-tracking.com",
  "hulfingtonpost.com",
  "blackhatworth.com",
  "o-o-6-o-o.com",
  "rankings-analytics.com",
];

/** `true` si el host del referrer (ya en minusculas, sin esquema ni ruta) es un dominio de spam conocido. */
export function isSpamReferrerHost(
  host: string,
  blocklist: readonly string[] = SPAM_REFERRER_DOMAINS,
): boolean {
  const h = host.trim().toLowerCase();
  return blocklist.some((domain) => h === domain || h.endsWith(`.${domain}`));
}
