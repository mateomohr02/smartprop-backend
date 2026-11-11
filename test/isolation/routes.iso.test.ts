import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { listRoutes } from "../../src/shared/http/route-registry.js";
import { startIsolationWorld } from "../../test-utils/isolation-world.js";
import { ROUTE_CASES } from "./coverage/route-cases.js";
import { ROUTE_EXEMPTIONS } from "./coverage/route-exemptions.js";
import { routeKey } from "./engine/cases.js";
import { auditCoverage, runRouteCase, tenantMarkers } from "./engine/routes-engine.js";

/**
 * SEC-01 / SEC-02 / SEC-11 / SEC-14 / SEC-15 GENERADOS DESDE EL REGISTRO DE RUTAS DE PRODUCCION.
 * Se arma la app real (`createApp` + `registerModuleRoutes`), se enumera `listRoutes()` y por cada ruta se
 * genera su prueba. Una ruta agregada sin caso en `coverage/route-cases.ts` (o exencion con motivo en
 * `coverage/route-exemptions.ts`) hace fallar la suite. El motor se prueba aparte, contra rutas canario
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
