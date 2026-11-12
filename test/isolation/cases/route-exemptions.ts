import type { RouteExemption } from "../engine/cases.js";

/**
 * EXENCIONES DE RUTAS: rutas que NO manejan datos de ningun tenant. Cada entrada necesita un motivo
 * concreto (min. 20 caracteres) y la revisa un humano en el PR: es la unica forma de que una ruta
 * registrada no tenga caso de aislamiento. Una ruta con `resource`/`lists` NO puede eximirse.
 */
export const ROUTE_EXEMPTIONS: Record<string, RouteExemption> = {
  "GET /health": {
    reason:
      "Healthcheck de infraestructura (Railway/monitoreo): superficie internal, sin sesion, sin tenant y sin lectura de tablas de tenant.",
  },
  "GET /api/v1/catalog/property-types": {
    reason:
      "Catalogo global de solo lectura (tipos de inmueble, D9/D16): sin tenantId ni datos de ninguna inmobiliaria; la politica read_all de RLS lo sirve igual a todos los tenants y solo el superadmin escribe.",
  },
  "GET /api/v1/catalog/amenities": {
    reason:
      "Catalogo global de solo lectura (amenities, D9/D16): sin tenantId ni datos de ninguna inmobiliaria; la politica read_all de RLS lo sirve igual a todos los tenants y solo el superadmin escribe.",
  },
  "GET /api/v1/catalog/room-types": {
    reason:
      "Catalogo global de solo lectura (tipos de ambiente, D9/D16): sin tenantId ni datos de ninguna inmobiliaria; la politica read_all de RLS lo sirve igual a todos los tenants y solo el superadmin escribe.",
  },
};
