import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { listRoutes } from "../../src/shared/http/route-registry.js";
import { startIsolationWorld } from "../../test-utils/isolation-world.js";
import { ROUTE_CASES } from "./cases/route-cases.js";
import { ROUTE_EXEMPTIONS } from "./cases/route-exemptions.js";
import { routeKey } from "./engine/cases.js";
import { auditCoverage, runRouteCase, tenantMarkers } from "./engine/routes-engine.js";

/**
 * SEC-01 / SEC-02 / SEC-11 / SEC-14 / SEC-15 GENERADOS DESDE EL REGISTRO DE RUTAS DE PRODUCCION.
 * Se arma la app real (`createApp` + `registerModuleRoutes`), se enumera `listRoutes()` y por cada ruta se
 * genera su prueba. Una ruta agregada sin caso en `cases/route-cases.ts` (o exencion con motivo en
 * `cases/route-exemptions.ts`) hace fallar la suite. El motor se prueba aparte, contra rutas canario
 * y rutas deliberadamente vulnerables, en `engine.iso.test.ts`.
 */
const world = await startIsolationWorld();
const { app, registry } = world.buildApp();
const routes = listRoutes(registry);
const problems = auditCoverage(routes, ROUTE_CASES, ROUTE_EXEMPTIONS);

afterAll(async () => {
  await world.stop();
});

describe("aislamiento · cobertura del registro de rutas", () => {
  it("el registro de produccion tiene rutas (una suite vacia no prueba nada)", () => {
    expect(routes.length).toBeGreaterThan(0);
  });

  it("toda ruta registrada tiene un caso de aislamiento o una exencion con motivo", () => {
    expect(
      problems.map((problem) => problem.message),
      "Hay rutas sin cobertura de aislamiento (la suite es bloqueante)",
    ).toEqual([]);
  });
});

describe("aislamiento · SEC-01/SEC-02 generado por ruta", () => {
  for (const route of routes) {
    const key = routeKey(route);
    const problem = problems.find((item) => item.key === key);
    const entry = ROUTE_CASES[key];
    const exemption = ROUTE_EXEMPTIONS[key];
    const sec = route.surface === "public" ? "SEC-02" : "SEC-01";

    it(`${sec} · ${key} [${route.surface}]${exemption ? " · exenta" : ""}`, async () => {
      if (problem) expect.fail(problem.message);
      if (exemption) {
        // Exenta: no maneja datos de tenant. Se verifica igual que no devuelva datos de ningun tenant.
        if (route.surface === "internal" && route.method === "get" && !route.path.includes(":")) {
          const res = await request(app).get(route.path);
          const markers = [...tenantMarkers(world, "a"), ...tenantMarkers(world, "b")];
          expect(markers.filter((marker) => res.text.includes(marker))).toEqual([]);
        }
        return;
      }
      const violations = await runRouteCase(world, app, route, entry!);
      expect(violations, violations.join("\n")).toEqual([]);
    });
  }
});

/**
 * SEC-02 sobre las rutas PUBLICAS REALES (M4-05). `routes.iso` ya genera un caso por cada ruta del registro; esto fija,
 * ademas, QUE rutas publicas hay y que ninguna queda fuera: si una ruta `public` se registra sin pasar por el motor de
 * SEC-02 (o se cambia su superficie para escapar de el), la suite falla con el nombre de la ruta.
 */
describe("aislamiento · SEC-02 · rutas publicas reales", () => {
  const publicRoutes = routes.filter((route) => route.surface === "public");
  const EXPECTED = [
    "GET /api/v1/public/site",
    "GET /api/v1/public/listings",
    "GET /api/v1/public/listings/map",
    "GET /api/v1/public/listings/:locale/:slug",
    "GET /api/v1/public/amenities",
    "GET /api/v1/public/locations",
    "GET /api/v1/public/sitemap",
    // Formulario de contacto (M5-02): firma HMAC, honeypot, Turnstile y rate limit; crea leads.
    "POST /api/v1/public/leads",
    // Ingesta de metricas (M6-02).
    "POST /api/v1/public/events",
    "POST /api/v1/public/searches",
    // Blog publico (M7-02): lista y detalle de notas.
    "GET /api/v1/public/posts",
    "GET /api/v1/public/posts/:locale/:slug",
    "POST /api/v1/public/site/preview",
    "GET /api/v1/public/site/preview/:sessionId",
    "DELETE /api/v1/public/site/preview/:sessionId",
  ].sort();

  it("el registro tiene EXACTAMENTE las rutas publicas del sitio (las seis de lectura de M4-02, el formulario de M5-02, la ingesta de metricas de M6-02 y el blog de M7-02) y ninguna ruta de /public/ con otra superficie", () => {
    expect(publicRoutes.map(routeKey).sort()).toEqual(EXPECTED);
    // La unica ruta bajo /public/ que no es de superficie `public` es el contacto comercial (M10-02: sin tenant, autenticada con la
    // IP firmada por el servidor de SmartProp). Cualquier otra con otra superficie es un intento de escapar de la firma del sitio.
    const disguised = routes.filter(
      (route) => route.path.startsWith("/api/v1/public/") && route.surface !== "public",
    );
    expect(disguised.map((route) => `${routeKey(route)} [${route.surface}]`)).toEqual([
      "POST /api/v1/public/commercial-inquiries [commercial]",
    ]);
  });

  it("ninguna esta exenta y cada una tiene un caso que prueba SEC-02 (sin firma, firma de A declarando B, clave inventada, firma vencida)", () => {
    for (const route of publicRoutes) {
      const key = routeKey(route);
      expect(ROUTE_EXEMPTIONS[key], `${key} no puede estar exenta`).toBeUndefined();
      const entry = ROUTE_CASES[key];
      if (!entry) expect.fail(`${key} necesita un caso`);
      if (entry.kind === "custom") {
        expect(entry.covers, `${key}: el caso propio debe cubrir SEC-02`).toContain("SEC-02");
      } else {
        // `public`: el motor ejecuta las cinco variantes de SEC-02 solo.
        expect(entry.kind).toBe("public");
      }
    }
  });
});
