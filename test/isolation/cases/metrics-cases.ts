import type { RouteCase } from "../engine/cases.js";

/**
 * INGESTA DE METRICAS (M6-02): SEC-02 con las rutas REALES `POST /api/v1/public/events` y `/searches`. El motor
 * prueba, por cada una, sin firma, firma de A declarando B, firma de B declarando A, clave inventada y firma
 * vencida (todos 401), y que la firma valida de A (con la IP y el user-agent del visitante DENTRO de la firma)
 * no es un 401 y no cambia nada de B. La aislacion de los DATOS (cada evento, rechazo y busqueda cae solo en el
 * tenant de la firma) esta en `metrics.iso.test.ts`.
 */
const VISITOR = {
  clientIp: "203.0.113.10",
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/126.0",
};

export const METRICS_CASES: Record<string, RouteCase> = {
  "POST /api/v1/public/events": {
    kind: "public",
    body: {
      events: [{ type: "page_view", pageType: "home", locale: "es" }],
      context: { userAgent: VISITOR.userAgent, country: "AR", region: "S" },
    },
    clientIp: VISITOR.clientIp,
    ownStatus: [204],
  },
  "POST /api/v1/public/searches": {
    kind: "public",
    body: { locale: "es", operation: "sale", resultCount: 0 },
    clientIp: VISITOR.clientIp,
    userAgent: VISITOR.userAgent,
    ownStatus: [204],
  },
};
