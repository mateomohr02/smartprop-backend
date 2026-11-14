import type { FeatureSet } from "@smartprop/shared";

/**
 * Ajustes del modulo `public-site` (rutas `/api/v1/public/**` de lectura que llama el servidor de cada sitio).
 * Variables `PUBLIC_*` de `config/env.ts`.
 */
export interface PublicSiteConfig {
  /**
   * Capa generosa por IP, ANTES de la firma: frena el barrido de rutas y de tenants con un ID inventado. Los
   * servidores de Vercel comparten IPs de salida entre muchos sitios, asi que este tope es alto a proposito.
   */
  ipPerMinute: number;
  /** Capa por tenant, DESPUES de la firma: un sitio desbocado no agota la capacidad de los demas. */
  tenantPerMinute: number;
  /**
   * Presupuesto APARTE y mas estricto de las rutas costosas (listado con filtros y conteo, mapa y sitemap:
   * recorren muchas filas). Mismo esquema: por IP antes de la firma y por tenant despues.
   */
  heavyIpPerMinute: number;
  heavyTenantPerMinute: number;
}

export const DEFAULT_PUBLIC_SITE_CONFIG: PublicSiteConfig = {
  ipPerMinute: 12_000,
  tenantPerMinute: 1_200,
  heavyIpPerMinute: 3_000,
  heavyTenantPerMinute: 300,
};

export function resolvePublicSiteConfig(
  overrides: Partial<PublicSiteConfig> | undefined,
): PublicSiteConfig {
  return { ...DEFAULT_PUBLIC_SITE_CONFIG, ...overrides };
}

/** Scope del contador por IP de las rutas livianas (sitio, detalle y ubicaciones: un solo presupuesto). */
export const PUBLIC_SITE_IP_SCOPE = "public-site:ip";
/** Scope del presupuesto aparte de las rutas costosas (listado, mapa y sitemap). */
export const PUBLIC_SITE_HEAVY_IP_SCOPE = "public-site:heavy:ip";

/**
 * Header de respuesta con los tags de cache de lo que se devolvio (separados por coma; `PUBLIC_RESOURCE_TAGS`
 * de `@smartprop/shared`). Es informativo: el sitio etiqueta su propio `fetch`; sirve para verificar que cada
 * respuesta se invalida con el tag correcto (L08) y nunca lleva tags de otro tenant.
 */
export const CACHE_TAGS_HEADER = "X-Cache-Tags";

/**
 * Funcionalidades habilitadas del tenant (plan + add-ons): decide las secciones visibles y los idiomas del
 * sitio. Las tablas `Subscription` y `TenantFeature` llegan en M8, que conecta la implementacion real; hasta
 * entonces el valor por defecto FALLA CERRADO (ninguna feature: solo el idioma principal y las secciones sin
 * feature), igual que `denyAllFeatureGate`. Se invoca dentro de la transaccion del tenant.
 */
export interface SiteFeatureSource {
  enabledFeatures(tenantId: string): Promise<FeatureSet>;
}

export const denyAllSiteFeatures: SiteFeatureSource = {
  enabledFeatures: () => Promise.resolve([]),
};
