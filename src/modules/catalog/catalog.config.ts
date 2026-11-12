/** Ajustes del modulo `catalog` (variables `CATALOG_*` de `config/env.ts`). */
export interface CatalogConfig {
  /** Barrios `pending_review` que puede acumular una inmobiliaria. */
  maxPendingPerTenant: number;
  /** Altas de barrios por hora. */
  createPerTenantPerHour: number;
  createPerUserPerHour: number;
  /** Busquedas por minuto (autocompletado). */
  searchPerTenantPerMinute: number;
  searchPerUserPerMinute: number;
  /** Umbrales de `pg_trgm` (ver `LocationSearchPlan`). */
  similarityThreshold: number;
  wordSimilarityThreshold: number;
  /** Cuantos parecidos devuelve el alta de un barrio. */
  similarLimit: number;
}

export const DEFAULT_CATALOG_CONFIG: CatalogConfig = {
  maxPendingPerTenant: 50,
  createPerTenantPerHour: 20,
  createPerUserPerHour: 10,
  searchPerTenantPerMinute: 600,
  searchPerUserPerMinute: 120,
  similarityThreshold: 0.3,
  wordSimilarityThreshold: 0.6,
  similarLimit: 5,
};

export function resolveCatalogConfig(overrides: Partial<CatalogConfig> = {}): CatalogConfig {
  return { ...DEFAULT_CATALOG_CONFIG, ...overrides };
}

/** Scopes de los contadores de rate limit (`LoginRateLimit`; se guardan hasheados). */
export const CATALOG_SCOPES = {
  searchTenant: "catalog:search:tenant",
  searchUser: "catalog:search:user",
  createTenant: "catalog:neighborhood:tenant",
  createUser: "catalog:neighborhood:user",
} as const;
