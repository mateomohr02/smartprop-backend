/** Feature del plan que habilita el blog (D1.1: se oculta, no se borra). Ver `FEATURE_KEYS` de `@smartprop/shared`. */
export const BLOG_FEATURE = "blog";

/** Ajustes del modulo `blog`. Sin variables de entorno propias: los valores por defecto son los del diseño. */
export interface BlogConfig {
  /** Escrituras (alta, edicion, transicion) por minuto, por inmobiliaria. */
  writePerTenantPerMinute: number;
  /** Escrituras por minuto, por usuario de la sesion. */
  writePerUserPerMinute: number;
  /** Firmas de subida de imagenes por hora: por inmobiliaria y por usuario (cada uno con su contador). */
  signPerTenantPerHour: number;
  signPerUserPerHour: number;
  /** Filas de la tabla de metricas por nota (P6). */
  metricsMaxRows: number;
}

export const DEFAULT_BLOG_CONFIG: BlogConfig = {
  writePerTenantPerMinute: 300,
  writePerUserPerMinute: 60,
  signPerTenantPerHour: 600,
  signPerUserPerHour: 200,
  metricsMaxRows: 50,
};

export function resolveBlogConfig(overrides: Partial<BlogConfig> | undefined): BlogConfig {
  return { ...DEFAULT_BLOG_CONFIG, ...overrides };
}

/** Scopes de los contadores de rate limit (se guardan hasheados). */
export const BLOG_SCOPES = {
  writeTenant: "blog:write:tenant",
  writeUser: "blog:write:user",
  signTenant: "blog:sign:tenant",
  signUser: "blog:sign:user",
} as const;

/**
 * Pagina maxima de la lista del panel (igual criterio que `MAX_LIST_PAGE` de inventario: un `page` enorme obliga a la
 * base a recorrer y descartar `OFFSET` filas).
 */
export const MAX_POST_LIST_PAGE = 1000;
