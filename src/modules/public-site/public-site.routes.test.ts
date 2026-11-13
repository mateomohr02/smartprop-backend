import type { Sequelize } from "sequelize";
import { describe, expect, it } from "vitest";
import { createRouteRegistry, listRoutes } from "../../shared/http/route-registry.js";
import { DEFAULT_PUBLIC_SITE_CONFIG } from "./public-site.config.js";
import { registerPublicSiteRoutes } from "./public-site.routes.js";

describe("rutas publicas del sitio: registro (L01)", () => {
  const registry = createRouteRegistry();
  registerPublicSiteRoutes(registry, {
    sequelize: {} as Sequelize,
    locationKey: "secreto-de-prueba",
  });
  const routes = listRoutes(registry);

  it("registra las seis rutas de lectura, todas de superficie public y solo GET", () => {
    expect(routes.map((route) => `${route.method.toUpperCase()} ${route.path}`).sort()).toEqual(
      [
        "GET /api/v1/public/listings",
        "GET /api/v1/public/listings/:locale/:slug",
        "GET /api/v1/public/listings/map",
        "GET /api/v1/public/locations",
        "GET /api/v1/public/site",
        "GET /api/v1/public/sitemap",
      ].sort(),
    );
    for (const route of routes) {
      expect(route.surface).toBe("public");
      expect(route.hasBody).toBe(false);
      // Rate limit por IP (antes de la firma) y por tenant (despues).
      expect(route.rateLimited, route.path).toBe(true);
      expect(route.tenantRateLimited, route.path).toBe(true);
    }
  });

  it("los limites por defecto dejan holgura a un sitio con trafico real", () => {
    expect(DEFAULT_PUBLIC_SITE_CONFIG.ipPerMinute).toBeGreaterThanOrEqual(
      DEFAULT_PUBLIC_SITE_CONFIG.tenantPerMinute,
    );
    expect(DEFAULT_PUBLIC_SITE_CONFIG.tenantPerMinute).toBeGreaterThanOrEqual(1_200);
  });
});
