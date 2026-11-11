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
};
