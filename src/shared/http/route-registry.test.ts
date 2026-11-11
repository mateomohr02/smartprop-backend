import type { UserRole } from "@smartprop/shared";
import express, { type RequestHandler } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { denyAllFeatureGate } from "../middlewares/validateSubscription.js";
import { createErrorHandler } from "../middlewares/errorHandler.js";
import {
  createRouteRegistry,
  listRoutes,
  RouteDefinitionError,
  type MountContext,
  type RouteSpec,
} from "./route-registry.js";

const ok: RequestHandler = (_req, res) => {
  res.json({ status: "success", data: null });
};

const base = { handler: ok } as const;
const limit = { scope: "t", limit: 5, windowMs: 1000 } as const;

/** Middleware de prueba que anota su nombre y deja pasar. */
function tracer(trail: string[]) {
  const step =
    (name: string): RequestHandler =>
    (_req, _res, next) => {
      trail.push(name);
      next();
    };
  return step;
}

describe("defineRoute · validaciones de la declaracion", () => {
  const bad = (spec: RouteSpec, message: RegExp) => {
    expect(() => createRouteRegistry().defineRoute(spec)).toThrow(RouteDefinitionError);
    expect(() => createRouteRegistry().defineRoute(spec)).toThrow(message);
  };

  it("el prefijo debe coincidir con la superficie", () => {
    bad(
      { ...base, method: "get", path: "/api/v1/leads", surface: "public", rateLimit: limit },
      /publica/,
    );
    bad(
      { ...base, method: "get", path: "/api/v1/login", surface: "auth", rateLimit: limit },
      /auth/,
    );
    bad(
      { ...base, method: "get", path: "/api/v1/auth/x", surface: "panel", rateLimit: limit },
      /panel/,
    );
    bad({ ...base, method: "get", path: "/api/v1/public/x", surface: "panel" }, /panel/);
    bad({ ...base, method: "get", path: "/api/v1/admin/x", surface: "panel" }, /panel/);
    bad({ ...base, method: "get", path: "/api/v1/x", surface: "admin" }, /admin/);
    bad(
      {
        ...base,
        method: "post",
        path: "/api/v1/x",
        surface: "webhook",
        verify: ok,
        rateLimit: limit,
      },
      /webhook/i,
    );
    bad({ ...base, method: "get", path: "/api/v1/health", surface: "internal" }, /interna/);
    bad({ ...base, method: "get", path: "health", surface: "internal" }, /empezar con/);
  });

  it("un webhook exige verify; verify no aplica a otras superficies", () => {
    bad(
      {
        ...base,
        method: "post",
        path: "/api/v1/webhooks/mp",
        surface: "webhook",
        rateLimit: limit,
      },
      /verify/,
    );
    bad({ ...base, method: "get", path: "/health", surface: "internal", verify: ok }, /verify/);
  });

  it("panel: roles solo de tenant; admin solo superadmin; el resto sin roles", () => {
    bad(
      { ...base, method: "get", path: "/api/v1/x", surface: "panel", roles: ["superadmin"] },
      /roles de tenant/,
    );
    bad(
      { ...base, method: "get", path: "/api/v1/x", surface: "panel", roles: [] },
      /roles de tenant/,
    );
    bad(
      { ...base, method: "get", path: "/api/v1/admin/x", surface: "admin", roles: ["owner"] },
      /superadmin/,
    );
    bad(
      { ...base, method: "get", path: "/health", surface: "internal", roles: ["owner"] },
      /roles/,
    );
  });

  it("todo :param de una ruta de panel debe declarar su recurso", () => {
    bad({ ...base, method: "get", path: "/api/v1/users/:id", surface: "panel" }, /:id no declara/);
    bad(
      {
        ...base,
        method: "get",
        path: "/api/v1/users/:id",
        surface: "panel",
        resource: { param: "otro", model: "User" },
      },
      /:otro no esta en la ruta/,
    );
    bad(
      {
        ...base,
        method: "get",
        path: "/api/v1/things/:id",
        surface: "panel",
        resource: { param: "id", model: "Thing" },
      },
      /Thing no esta en MODEL_REGISTRY/,
    );
    bad(
      { ...base, method: "get", path: "/api/v1/things", surface: "panel", lists: "Thing" },
      /MODEL_REGISTRY/,
    );
  });

  it("resource, lists, subscription y feature son solo de panel", () => {
    const admin = { ...base, method: "get", path: "/api/v1/admin/x", surface: "admin" } as const;
    bad({ ...admin, lists: "User" }, /solo de rutas de panel/);
    bad({ ...admin, subscription: "exempt" }, /subscription/);
    bad({ ...admin, feature: "metrics" }, /feature/);
  });

  it("public, auth y webhook sin rateLimit se rechazan al declararlas (arranque)", () => {
    bad({ ...base, method: "get", path: "/api/v1/public/x", surface: "public" }, /exige rateLimit/);
    bad(
      { ...base, method: "post", path: "/api/v1/auth/login", surface: "auth" },
      /exige rateLimit/,
    );
    bad(
      { ...base, method: "post", path: "/api/v1/webhooks/mp", surface: "webhook", verify: ok },
      /exige rateLimit/,
    );
    // Un arreglo vacio tampoco cuenta.
    bad(
      { ...base, method: "post", path: "/api/v1/auth/login", surface: "auth", rateLimit: [] },
      /exige rateLimit/,
    );
    // Con limite valido se declaran; las superficies con sesion no lo exigen.
    const registry = createRouteRegistry();
    registry.defineRoute({
      ...base,
      method: "post",
      path: "/api/v1/auth/login",
      surface: "auth",
      rateLimit: limit,
    });
    registry.defineRoute({ ...base, method: "get", path: "/api/v1/users", surface: "panel" });
  });

  it("valida el rateLimit (enteros positivos; por email solo en auth; tenant solo en public)", () => {
    const auth = { ...base, method: "post", path: "/api/v1/auth/x", surface: "auth" } as const;
    bad({ ...auth, rateLimit: { ...limit, limit: 0 } }, /enteros positivos/);
    bad({ ...auth, rateLimit: { ...limit, windowMs: 1.5 } }, /enteros positivos/);
    bad(
      {
        ...base,
        method: "get",
        path: "/api/v1/public/x",
        surface: "public",
        rateLimit: { ...limit, by: "body-email" },
      },
      /body-email/,
    );
    bad(
      { ...auth, rateLimit: limit, tenantRateLimit: { limit: 1, windowMs: 1 } },
      /tenantRateLimit/,
    );
  });

  it("rechaza comodines y parametros en el primer segmento y segmentos no literales", () => {
    for (const path of [
      "/:tenant/x",
      "/*",
      "/*splat",
      "/api/v1/users/*",
      "/api/v1/(users|leads)",
      "/api/v1/users/:id?",
      "/api/v1/us+ers",
      "/API/v1/users",
      "/api//users",
      "/",
    ]) {
      expect(
        () =>
          createRouteRegistry().defineRoute({ ...base, method: "get", path, surface: "internal" }),
        path,
      ).toThrow(RouteDefinitionError);
    }
    // Literales con guion y parametros desde el segundo segmento si.
    createRouteRegistry().defineRoute({
      ...base,
      method: "get",
      path: "/health",
      surface: "internal",
    });
    createRouteRegistry().defineRoute({
      ...base,
      method: "get",
      path: "/api/v1/public/listings/:locale/:slug",
      surface: "public",
      rateLimit: limit,
    });
  });

  it("rechaza rutas duplicadas aunque cambie el nombre del parametro", () => {
    const registry = createRouteRegistry();
    const spec: RouteSpec = {
      ...base,
      method: "get",
      path: "/api/v1/users/:id",
      surface: "panel",
      resource: { param: "id", model: "User" },
    };
    registry.defineRoute(spec);
    expect(() =>
      registry.defineRoute({
        ...spec,
        path: "/api/v1/users/:userId",
        resource: { param: "userId", model: "User" },
      }),
    ).toThrow(/duplicada/);
    // Mismo path con otro metodo es otra ruta.
    registry.defineRoute({ ...spec, method: "put" });
  });
});

describe("listRoutes · metadatos para la suite de aislamiento", () => {
  it("expone superficie, roles, recursos, listados, suscripcion y feature de todo lo registrado", () => {
    const registry = createRouteRegistry();
    registry
      .defineRoute({ ...base, method: "get", path: "/health", surface: "internal" })
      .defineRoute({
        ...base,
        method: "get",
        path: "/api/v1/public/site",
        surface: "public",
        rateLimit: limit,
      })
      .defineRoute({
        ...base,
        method: "get",
        path: "/api/v1/users",
        surface: "panel",
        lists: "User",
      })
      .defineRoute({
        ...base,
        method: "post",
        path: "/api/v1/users/:id/deactivate",
        surface: "panel",
        roles: ["owner", "admin"],
        resource: { param: "id", model: "User" },
        body: z.object({}),
      })
      .defineRoute({
        ...base,
        method: "get",
        path: "/api/v1/billing/subscription",
        surface: "panel",
        subscription: "exempt",
        feature: "billing",
      })
      .defineRoute({ ...base, method: "get", path: "/api/v1/admin/audit", surface: "admin" })
      .defineRoute({
        ...base,
        method: "post",
        path: "/api/v1/webhooks/mercadopago",
        surface: "webhook",
        verify: ok,
        rateLimit: { scope: "mp", limit: 10, windowMs: 1000 },
      });

    const routes = listRoutes(registry);
    expect(routes).toHaveLength(7);
    const by = (method: string, path: string) =>
      routes.find((route) => route.method === method && route.path === path)!;

    expect(by("get", "/health")).toMatchObject({ surface: "internal", roles: [], resources: [] });
    expect(by("get", "/api/v1/public/site")).toMatchObject({
      surface: "public",
      subscription: "none",
      rateLimited: true,
      tenantRateLimited: true,
    });
    expect(by("get", "/api/v1/users")).toMatchObject({
      surface: "panel",
      roles: ["owner", "admin", "agent"],
      lists: "User",
      subscription: "required",
    });
    expect(by("post", "/api/v1/users/:id/deactivate")).toMatchObject({
      roles: ["owner", "admin"],
      resources: [{ param: "id", model: "User" }],
      hasBody: true,
    });
    expect(by("get", "/api/v1/billing/subscription")).toMatchObject({
      subscription: "exempt",
      feature: "billing",
    });
    expect(by("get", "/api/v1/admin/audit")).toMatchObject({
      surface: "admin",
      roles: ["superadmin"],
    });
    expect(by("post", "/api/v1/webhooks/mercadopago")).toMatchObject({
      surface: "webhook",
      rateLimited: true,
    });
    // Los metadatos no exponen handlers ni schemas.
    expect(JSON.stringify(routes)).not.toContain("handler");
  });
});

describe("buildRouter · orden de middlewares de L01 por superficie", () => {
  function context(trail: string[]): MountContext {
    const step = tracer(trail);
    return {
      validateSiteSignature: step("validateSiteSignature"),
      tenantTransaction: step("tenantTransaction"),
      authenticatePanel: step("authenticate"),
      authenticateAdmin: step("authenticateAdmin"),
      featureGate: { isEnabled: () => (trail.push("requireFeature"), Promise.resolve(true)) },
      rateLimiter: {
        consume: () => (
          trail.push("rateLimit"),
          Promise.resolve({ allowed: true, remaining: 1, retryAfter: 1 })
        ),
        reset: () => Promise.resolve(),
        cleanupExpired: () => Promise.resolve(0),
      },
    };
  }

  /** En la prueba, `authenticate` simula la sesion que dejaria el real. */
  function appFor(
    registry: ReturnType<typeof createRouteRegistry>,
    trail: string[],
    role: UserRole = "owner",
  ) {
    const ctx = context(trail);
    const authenticate =
      (name: string): RequestHandler =>
      (_req, res, next) => {
        trail.push(name);
        res.locals.session = {
          userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          tenantId: role === "superadmin" ? null : "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          role,
          sid: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          tenantStatus: "active",
        };
        next();
      };
    const app = express();
    app.use(express.json());
    registry.mount(app, {
      ...ctx,
      authenticatePanel: authenticate("authenticate"),
      authenticateAdmin: authenticate("authenticateAdmin"),
      validateSiteSignature: (_req, res, next) => {
        trail.push("validateSiteSignature");
        res.locals.site = {
          tenantId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          tenantStatus: "active",
        };
        next();
      },
    });
    app.use(createErrorHandler({ nodeEnv: "test" }));
    return app;
  }

  it("publica: rate limit IP -> firma -> rate limit tenant -> tenant operativo -> transaccion -> body -> handler", async () => {
    const trail: string[] = [];
    const step = tracer(trail);
    const registry = createRouteRegistry().defineRoute({
      method: "post",
      path: "/api/v1/public/leads",
      surface: "public",
      rateLimit: { scope: "leads", limit: 5, windowMs: 1000 },
      body: z.object({ name: z.string() }),
      middlewares: [step("extra")],
      handler: (_req, res) => {
        trail.push("handler");
        res.json({ status: "success", data: null });
      },
    });
    const res = await request(appFor(registry, trail))
      .post("/api/v1/public/leads")
      .send({ name: "x" });
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(trail).toEqual([
      "rateLimit",
      "validateSiteSignature",
      "rateLimit",
      "tenantTransaction",
      "extra",
      "handler",
    ]);
  });

  it("panel: authenticate -> restrictTo -> suscripcion -> feature -> uuid -> body -> handler", async () => {
    const trail: string[] = [];
    const registry = createRouteRegistry().defineRoute({
      method: "post",
      path: "/api/v1/users/:id/deactivate",
      surface: "panel",
      roles: ["owner", "admin"],
      resource: { param: "id", model: "User" },
      feature: "team",
      body: z.object({ reason: z.string() }),
      handler: (_req, res) => {
        trail.push("handler");
        res.json({ status: "success", data: null });
      },
    });
    const app = appFor(registry, trail);
    const id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const res = await request(app).post(`/api/v1/users/${id}/deactivate`).send({ reason: "baja" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(trail).toEqual(["authenticate", "requireFeature", "handler"]);

    // Cada capa corta antes de la siguiente: id invalido -> 404 sin llegar al body ni al handler.
    trail.length = 0;
    expect((await request(app).post("/api/v1/users/xyz/deactivate").send({})).status).toBe(404);
    expect(trail).toEqual(["authenticate", "requireFeature"]);
    trail.length = 0;
    expect((await request(app).post(`/api/v1/users/${id}/deactivate`).send({})).status).toBe(422);
    expect(trail).not.toContain("handler");
  });

  it("panel: un rol fuera de la lista da 403 antes de suscripcion, feature y handler", async () => {
    const trail: string[] = [];
    const registry = createRouteRegistry().defineRoute({
      method: "delete",
      path: "/api/v1/users/:id",
      surface: "panel",
      roles: ["owner", "admin"],
      resource: { param: "id", model: "User" },
      feature: "team",
      handler: (_req, res) => {
        trail.push("handler");
        res.json({});
      },
    });
    const res = await request(appFor(registry, trail, "agent")).delete(
      "/api/v1/users/cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    );
    expect(res.status).toBe(403);
    expect(trail).toEqual(["authenticate"]);
  });

  it("panel con subscription exempt no monta validateSubscription", async () => {
    const trail: string[] = [];
    const registry = createRouteRegistry().defineRoute({
      method: "get",
      path: "/api/v1/billing/subscription",
      surface: "panel",
      subscription: "exempt",
      handler: ok,
    });
    const app = express();
    registry.mount(app, {
      ...context(trail),
      authenticatePanel: (_req, res, next) => {
        res.locals.session = {
          userId: "u",
          tenantId: "t",
          role: "owner",
          sid: "s",
          tenantStatus: "blocked",
        };
        next();
      },
    });
    expect((await request(app).get("/api/v1/billing/subscription")).status).toBe(200);
  });

  it("admin: authenticate de superadmin -> restrictTo; sin suscripcion ni feature", async () => {
    const trail: string[] = [];
    const registry = createRouteRegistry().defineRoute({
      method: "get",
      path: "/api/v1/admin/audit",
      surface: "admin",
      handler: (_req, res) => {
        trail.push("handler");
        res.json({});
      },
    });
    const app = appFor(registry, trail, "superadmin");
    expect((await request(app).get("/api/v1/admin/audit")).status).toBe(200);
    expect(trail).toEqual(["authenticateAdmin", "handler"]);
  });

  it("webhook: corre su verify; internal: sin cadena de tenant", async () => {
    const trail: string[] = [];
    const step = tracer(trail);
    const registry = createRouteRegistry()
      .defineRoute({
        method: "post",
        path: "/api/v1/webhooks/mp",
        surface: "webhook",
        verify: step("verify"),
        rateLimit: limit,
        handler: ok,
      })
      .defineRoute({ method: "get", path: "/health", surface: "internal", handler: ok });
    const app = appFor(registry, trail);
    await request(app).post("/api/v1/webhooks/mp").send({});
    await request(app).get("/health");
    expect(trail).toEqual(["rateLimit", "verify"]);
  });

  it("auth: solo rate limit(s) -> noStore -> body -> handler; sin authenticate ni tenant", async () => {
    const trail: string[] = [];
    const registry = createRouteRegistry().defineRoute({
      method: "post",
      path: "/api/v1/auth/login",
      surface: "auth",
      rateLimit: [limit, { scope: "email", limit: 3, windowMs: 1000, by: "body-email" }],
      body: z.object({ email: z.string() }),
      handler: (_req, res) => {
        trail.push("handler");
        res.json({ status: "success", data: null });
      },
    });
    const res = await request(appFor(registry, trail))
      .post("/api/v1/auth/login")
      .send({ email: "a" });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(trail).toEqual(["rateLimit", "rateLimit", "handler"]);
    expect(listRoutes(registry)[0]).toMatchObject({
      surface: "auth",
      roles: [],
      rateLimited: true,
    });
  });

  it("auth: el contador por email usa el email normalizado del cuerpo, antes de cualquier busqueda", async () => {
    const seen: string[] = [];
    const registry = createRouteRegistry().defineRoute({
      method: "post",
      path: "/api/v1/auth/login",
      surface: "auth",
      rateLimit: { scope: "email", limit: 3, windowMs: 1000, by: "body-email" },
      handler: ok,
    });
    const app = express();
    app.use(express.json());
    registry.mount(app, {
      featureGate: denyAllFeatureGate,
      rateLimiter: {
        consume: ({ scope, value }) => {
          seen.push(`${scope}=${value}`);
          return Promise.resolve({
            allowed: value !== "bloqueado@example.com",
            remaining: 0,
            retryAfter: 7,
          });
        },
        reset: () => Promise.resolve(),
        cleanupExpired: () => Promise.resolve(0),
      },
    });
    app.use(createErrorHandler({ nodeEnv: "test" }));
    const first = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: " Ana@Example.COM " });
    expect(first.status).toBe(200);
    const blocked = await request(app)
      .post("/api/v1/auth/login")
      .send({ email: "Bloqueado@example.com" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers["retry-after"]).toBe("7");
    // Sin email string en el cuerpo no hay clave que limitar: sigue al handler.
    await request(app).post("/api/v1/auth/login").send({ email: 5 });
    expect(seen).toEqual(["email=ana@example.com", "email=bloqueado@example.com"]);
  });

  it("publica: la capa por tenant corre con el tenant de la firma y corta con 429", async () => {
    const tenant = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const consumed: string[] = [];
    const registry = createRouteRegistry().defineRoute({
      method: "get",
      path: "/api/v1/public/site",
      surface: "public",
      rateLimit: { scope: "site", limit: 100, windowMs: 1000 },
      tenantRateLimit: { limit: 2, windowMs: 1000 },
      handler: ok,
    });
    const app = express();
    registry.mount(app, {
      featureGate: denyAllFeatureGate,
      validateSiteSignature: (_req, res, next) => {
        res.locals.site = { tenantId: tenant, tenantStatus: "active" };
        next();
      },
      tenantTransaction: (_req, _res, next) => next(),
      rateLimiter: {
        consume: ({ scope, value, limit: max }) => {
          consumed.push(`${scope}|${value === tenant ? "tenant" : "ip"}|${max}`);
          return Promise.resolve({
            allowed: !scope.endsWith(":tenant"),
            remaining: 0,
            retryAfter: 3,
          });
        },
        reset: () => Promise.resolve(),
        cleanupExpired: () => Promise.resolve(0),
      },
    });
    app.use(createErrorHandler({ nodeEnv: "test" }));
    const res = await request(app).get("/api/v1/public/site");
    expect(res.status).toBe(429);
    expect(consumed).toEqual(["site|ip|100", "site:tenant|tenant|2"]);
  });

  it("falla al montar si falta una dependencia que la superficie exige", () => {
    const registry = createRouteRegistry()
      .defineRoute({
        method: "get",
        path: "/api/v1/public/x",
        surface: "public",
        rateLimit: limit,
        handler: ok,
      })
      .defineRoute({
        method: "get",
        path: "/api/v1/limited",
        surface: "panel",
        handler: ok,
      });
    const rateLimiter = {
      consume: () => Promise.resolve({ allowed: true, remaining: 1, retryAfter: 1 }),
      reset: () => Promise.resolve(),
      cleanupExpired: () => Promise.resolve(0),
    };
    expect(() => registry.buildRouter({ featureGate: denyAllFeatureGate, rateLimiter })).toThrow(
      /validateSiteSignature/,
    );
    // Sin limitador, una ruta con rateLimit no se puede montar (no queda sin proteccion).
    expect(() => registry.buildRouter({ featureGate: denyAllFeatureGate })).toThrow(/rate limiter/);
    const limited = createRouteRegistry().defineRoute({
      method: "get",
      path: "/x",
      surface: "internal",
      rateLimit: { scope: "x", limit: 1, windowMs: 1000 },
      handler: ok,
    });
    expect(() => limited.buildRouter({ featureGate: denyAllFeatureGate })).toThrow(/rate limiter/);
  });
});
