import type { PanelCase, RouteCase } from "../engine/cases.js";

/**
 * PANEL DE METRICAS (M6-03): SEC-01 con las rutas REALES `GET /api/v1/metrics/*`. Lo sembrado (`seed.ts`) da a cada tenant un
 * resumen diario con una campania propia (`iso-campania-a|b`), una busqueda sin resultados y un rechazo, de AYER y de HOY segun
 * la base. El motor pide cada ruta con un usuario de A: la respuesta de control propia debe funcionar y traer lo de A, y
 * ninguna respuesta puede contener datos de B; el embudo de una publicacion de B responde 404 identico al de un id inexistente.
 * La aislacion de los agregados con datos distintos por tenant esta en `metrics-panel.int.test.ts`.
 */
const isoDay = (offsetDays: number): string =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
/** Rango que incluye el resumen sembrado (ayer) y el rechazo de hoy segun el reloj de la base. */
const RANGE = { from: isoDay(-5), to: isoDay(1) };

const panelMetrics = (extra: Partial<PanelCase> = {}): PanelCase => ({
  kind: "panel",
  query: RANGE,
  ownStatus: [200],
  ...extra,
});

export const METRICS_PANEL_CASES: Record<string, RouteCase> = {
  "GET /api/v1/metrics/overview": panelMetrics(),
  "GET /api/v1/metrics/traffic": panelMetrics({
    query: { ...RANGE, groupBy: "campaign" },
    expectOwnMarkers: (world) => [world.seed.a.metricCampaign],
  }),
  "GET /api/v1/metrics/listings/:id/funnel": panelMetrics({
    params: (world) => ({ id: { own: world.seed.a.listingId, foreign: world.seed.b.listingId } }),
  }),
  // D34: metricas de UNA publicacion. La de B responde 404 identico a un id inexistente; la propia trae lo de A.
  "GET /api/v1/metrics/listings/:id": panelMetrics({
    params: (world) => ({ id: { own: world.seed.a.listingId, foreign: world.seed.b.listingId } }),
    expectOwnMarkers: (world) => [world.seed.a.listingId],
  }),
  "GET /api/v1/metrics/leads": panelMetrics(),
  "GET /api/v1/metrics/searches/unmet": panelMetrics(),
  "GET /api/v1/metrics/rejections": panelMetrics(),
};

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
