import { afterAll, describe, expect, it } from "vitest";
import { listRoutes } from "../../src/shared/http/route-registry.js";
import { startIsolationWorld } from "../../test-utils/isolation-world.js";
import {
  CANARY_CASES,
  defineCanaryRoutes,
  defineVulnerableRoutes,
  VULNERABLE_ROUTES,
} from "./cases/canary-routes.js";
import { ROUTE_CASES } from "./cases/route-cases.js";
import { ROUTE_EXEMPTIONS } from "./cases/route-exemptions.js";
import { routeKey, type RouteCase } from "./engine/cases.js";
import { auditCoverage, runRouteCase, tenantMarkers } from "./engine/routes-engine.js";

/**
 * Prueba del PROPIO MOTOR de aislamiento. Una suite generada que no detecta nada no vale: aca se le
 * dan rutas sanas (canario) que deben pasar y rutas deliberadamente rotas que DEBEN reportarse, y se
 * verifica que una ruta sin caso hace fallar la cobertura. Si alguien debilita el motor, esto falla.
 */
const world = await startIsolationWorld();
const healthy = world.buildApp(defineCanaryRoutes);
const broken = world.buildApp((registry) => {
  defineCanaryRoutes(registry);
  defineVulnerableRoutes(registry, world);
});
const brokenRoutes = listRoutes(broken.registry);
const canaryRoutes = listRoutes(healthy.registry).filter((route) => route.path.includes("canary"));

afterAll(async () => {
  await world.stop();
});

describe("motor · rutas canario sanas (deben cumplir SEC-01/SEC-02)", () => {
  for (const route of canaryRoutes) {
    const key = routeKey(route);
    it(`${route.surface === "public" ? "SEC-02" : "SEC-01"} · ${key}`, async () => {
      const entry = CANARY_CASES[key];
      expect(entry, `falta el caso canario de ${key}`).toBeDefined();
      const violations = await runRouteCase(world, healthy.app, route, entry!);
      expect(violations, violations.join("\n")).toEqual([]);
    });
  }
});

describe("motor · rutas vulnerables (el motor DEBE detectar cada fuga)", () => {
  for (const vulnerable of VULNERABLE_ROUTES) {
    it(`detecta ${vulnerable.key}`, async () => {
      const route = brokenRoutes.find((item) => routeKey(item) === vulnerable.key);
      expect(route, `${vulnerable.key} no esta registrada`).toBeDefined();
      const violations = await runRouteCase(world, broken.app, route!, vulnerable.case);
      expect(
        violations.some((violation) => violation.includes(vulnerable.expected)),
        `el motor no detecto la fuga de ${vulnerable.key}; violaciones: ${JSON.stringify(violations)}`,
      ).toBe(true);
    });
  }
});

describe("motor · cobertura", () => {
  const all: Record<string, RouteCase> = { ...ROUTE_CASES, ...CANARY_CASES };
  const routes = listRoutes(healthy.registry);

  it("las rutas canario y /health quedan cubiertas sin problemas", () => {
    expect(auditCoverage(routes, all, ROUTE_EXEMPTIONS)).toEqual([]);
  });

  it("una ruta nueva sin caso hace fallar la cobertura y el mensaje dice que agregar", () => {
    const problems = auditCoverage(listRoutes(broken.registry), all, ROUTE_EXEMPTIONS);
    const missing = problems.find((p) => p.key === "GET /api/v1/vuln/leak/:id");
    expect(missing?.message).toContain("Ruta SIN cobertura de aislamiento");
    expect(missing?.message).toContain("route-cases.ts");
    expect(missing?.message).toContain("caso 'panel'");
  });

  it("una ruta de panel con recurso no se puede eximir", () => {
    const problems = auditCoverage(
      routes,
      {},
      {
        ...ROUTE_EXEMPTIONS,
        "GET /api/v1/canary/invitations/:id": {
          reason: "intento de eximir una ruta con recurso por ID",
        },
      },
    );
    expect(problems.some((p) => p.message.includes("no se puede eximir"))).toBe(true);
  });

  it("una exencion sin motivo suficiente falla", () => {
    const problems = auditCoverage(routes, all, {
      ...ROUTE_EXEMPTIONS,
      "GET /api/v1/public/canary/ping": { reason: "corto" },
    });
    expect(problems.some((p) => p.message.includes("motivo de al menos 20"))).toBe(true);
  });

  it("una entrada huerfana (la ruta ya no existe) falla", () => {
    const problems = auditCoverage(
      routes,
      { ...all, "GET /api/v1/ya/no/existe": { kind: "admin" } },
      ROUTE_EXEMPTIONS,
    );
    expect(problems.some((p) => p.message.includes("Entrada huerfana"))).toBe(true);
  });

  it("un caso de superficie equivocada falla", () => {
    const problems = auditCoverage(
      routes,
      { ...all, "GET /api/v1/public/canary/ping": { kind: "panel" } },
      ROUTE_EXEMPTIONS,
    );
    expect(problems.some((p) => p.message.includes("superficie 'public'"))).toBe(true);
  });
});

describe("motor · tenantMarkers", () => {
  it("excluye SOLO la clave compartida a proposito (translationSlug), no cualquier valor repetido", () => {
    const markers = tenantMarkers(world, "b");
    // El slug sembrado es igual en A y B por diseno: no identifica a B.
    expect(markers).not.toContain(world.seed.b.translationSlug);
    // Lo demas del tenant si identifica (ids, emails...).
    expect(markers).toContain(world.seed.b.propertyId);
    expect(markers).toContain(world.seed.b.ownerEmail);

    // Un valor de B repetido por error en OTRA clave de A sigue siendo un marcador (una fuga se vería).
    const leaky = {
      ...world,
      seed: {
        ...world.seed,
        a: { ...world.seed.a, listingId: world.seed.b.listingId },
      },
    } as typeof world;
    expect(tenantMarkers(leaky, "b")).toContain(world.seed.b.listingId);
  });
});
