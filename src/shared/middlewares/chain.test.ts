import {
  ApiErrorResponseSchema,
  TENANT_STATUSES,
  type TenantStatus,
  type UserRole,
} from "@smartprop/shared";
import express, { type RequestHandler } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { notFound } from "../http/errors.js";
import { compose } from "./compose.js";
import { createErrorHandler, notFoundHandler } from "./errorHandler.js";
import { requireUuidParam } from "./requireUuidParam.js";
import { restrictTo } from "./restrictTo.js";
import { validateBody } from "./validateBody.js";
import { requireFeature, validateSubscription, type FeatureGate } from "./validateSubscription.js";
import { SITE_UNAVAILABLE_RETRY_AFTER_SECONDS, validateTenant } from "./validateTenant.js";

const TENANT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

/** App minima: un middleware de prueba fija la sesion/sitio (lo que en produccion hacen authenticate y la firma). */
function build(setup: RequestHandler, ...chain: RequestHandler[]) {
  const app = express();
  app.use(express.json());
  app.all("/x/:id", setup, ...chain, (_req, res) => {
    res.json({ status: "success", data: { ok: true } });
  });
  app.use(notFoundHandler);
  app.use(createErrorHandler({ nodeEnv: "test" }));
  return app;
}

const withSession =
  (role: UserRole, tenantStatus: TenantStatus | null = "active"): RequestHandler =>
  (_req, res, next) => {
    res.locals.session = {
      userId: USER,
      tenantId: role === "superadmin" ? null : TENANT,
      role,
      sid: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      tenantStatus,
    };
    next();
  };

describe("validateBody", () => {
  const schema = z.object({ name: z.string().min(1), address: z.object({ city: z.string() }) });
  const app = build(withSession("owner"), validateBody(schema));

  it("422 con el detalle por campo (notacion con puntos) y el sobre estandar", async () => {
    const res = await request(app).post("/x/1").send({ name: "", address: {} });
    expect(res.status).toBe(422);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({
      status: "fail",
      code: "VALIDATION_ERROR",
    });
    expect(res.body.errors.map((e: { field: string }) => e.field).sort()).toEqual([
      "address.city",
      "name",
    ]);
  });

  it("422 si no hay body", async () => {
    const res = await request(app).post("/x/1");
    expect(res.status).toBe(422);
  });

  it("body valido pasa y req.body queda parseado (sin los campos que el schema no declara)", async () => {
    let seen: unknown;
    const capture: RequestHandler = (req, _res, next) => {
      seen = req.body;
      next();
    };
    const res = await request(build(withSession("owner"), validateBody(schema), capture))
      .post("/x/1")
      .send({ name: "Ana", address: { city: "Cordoba" }, tenantId: "otro", role: "owner" });
    expect(res.status).toBe(200);
    expect(seen).toEqual({ name: "Ana", address: { city: "Cordoba" } });
  });
});

describe("restrictTo (D10, SEC-04)", () => {
  const app = (role: UserRole) => build(withSession(role), restrictTo("owner", "admin"));

  it.each(["owner", "admin"] as const)("%s pasa", async (role) => {
    expect((await request(app(role)).get("/x/1")).status).toBe(200);
  });

  it.each(["agent", "superadmin"] as const)("%s recibe 403 FORBIDDEN", async (role) => {
    const res = await request(app(role)).get("/x/1");
    expect(res.status).toBe(403);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({
      status: "fail",
      code: "FORBIDDEN",
    });
  });
});

describe("validateSubscription (L01 A5-A6, L11)", () => {
  const blocked: TenantStatus[] = ["blocked", "site_suspended", "canceled", "purged"];
  const passing: TenantStatus[] = ["provisioning", "active", "past_due"];

  it("cubre todos los estados del tenant", () => {
    expect([...blocked, ...passing].sort()).toEqual([...TENANT_STATUSES].sort());
  });

  it.each(blocked)("%s -> 403 SUBSCRIPTION_BLOCKED", async (status) => {
    const res = await request(build(withSession("owner", status), validateSubscription())).get(
      "/x/1",
    );
    expect(res.status).toBe(403);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({
      code: "SUBSCRIPTION_BLOCKED",
    });
  });

  it.each(passing)("%s -> pasa", async (status) => {
    const res = await request(build(withSession("agent", status), validateSubscription())).get(
      "/x/1",
    );
    expect(res.status).toBe(200);
  });

  it("lista blanca: un estado inesperado o ausente se bloquea (no falla abierto)", async () => {
    for (const status of ["trial", "ACTIVE", "", "refunded"] as unknown as TenantStatus[]) {
      const res = await request(build(withSession("owner", status), validateSubscription())).get(
        "/x/1",
      );
      expect(res.status, String(status)).toBe(403);
      expect(res.body.code).toBe("SUBSCRIPTION_BLOCKED");
    }
    const absent = await request(build(withSession("owner", null), validateSubscription())).get(
      "/x/1",
    );
    expect(absent.status).toBe(403);
  });

  it("el superadmin no pasa por validateSubscription", async () => {
    const res = await request(build(withSession("superadmin", null), validateSubscription())).get(
      "/x/1",
    );
    expect(res.status).toBe(200);
  });
});

describe("requireFeature (L01 A7-A8)", () => {
  const gate = (enabled: Set<string>): FeatureGate => ({
    isEnabled: ({ tenantId, feature }) => {
      expect(tenantId).toBe(TENANT);
      return Promise.resolve(enabled.has(feature));
    },
  });

  it("feature incluida pasa; no incluida -> 403 FEATURE_NOT_AVAILABLE", async () => {
    const app = (feature: string) =>
      build(withSession("owner"), requireFeature(feature, gate(new Set(["metrics"]))));
    expect((await request(app("metrics")).get("/x/1")).status).toBe(200);
    const res = await request(app("market-report")).get("/x/1");
    expect(res.status).toBe(403);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code: "FEATURE_NOT_AVAILABLE" });
  });

  it("si la consulta del plan falla, el error llega al handler (5xx), no se abre la feature", async () => {
    const failing: FeatureGate = { isEnabled: () => Promise.reject(new Error("db caida")) };
    const res = await request(build(withSession("owner"), requireFeature("metrics", failing))).get(
      "/x/1",
    );
    expect(res.status).toBe(500);
  });
});

describe("requireUuidParam y notFound", () => {
  it("un id que no es UUID responde 404 igual que un recurso ajeno", async () => {
    const app = build(withSession("owner"), requireUuidParam("id"));
    const bad = await request(app).get("/x/no-es-uuid");
    const good = await request(app).get(`/x/${TENANT}`);
    expect(bad.status).toBe(404);
    expect(good.status).toBe(200);
    // Mismo cuerpo que un recurso inexistente o de otro tenant (ambos son `notFound()`).
    const throws: RequestHandler = () => {
      throw notFound();
    };
    const absent = await request(build(withSession("owner"), throws)).get(`/x/${TENANT}`);
    expect(bad.body).toEqual(absent.body);
  });

  it("notFound() es 404 NOT_FOUND (nunca 403) con el mismo cuerpo que una ruta inexistente", async () => {
    const throws: RequestHandler = () => {
      throw notFound();
    };
    const res = await request(build(withSession("owner"), throws)).get("/x/1");
    const unknown = await request(build(withSession("owner"))).get("/otra");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ status: "fail", code: "NOT_FOUND" });
    expect(res.body.message).toBe(unknown.body.message);
  });
});

describe("validateTenant (L01 P2)", () => {
  const site =
    (tenantStatus: string): RequestHandler =>
    (_req, res, next) => {
      res.locals.site = { tenantId: TENANT, tenantStatus };
      next();
    };

  it.each(["site_suspended", "canceled", "purged"])("%s -> 503 con Retry-After", async (status) => {
    const res = await request(build(site(status), validateTenant())).get("/x/1");
    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe(String(SITE_UNAVAILABLE_RETRY_AFTER_SECONDS));
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({
      status: "error",
      code: "SERVICE_UNAVAILABLE",
    });
  });

  it.each(["provisioning", "active", "past_due", "blocked"])("%s -> pasa", async (status) => {
    expect((await request(build(site(status), validateTenant())).get("/x/1")).status).toBe(200);
  });
});

describe("compose", () => {
  it("corre en orden, corta ante el primer error y propaga excepciones sincronas", async () => {
    const order: string[] = [];
    const mark =
      (name: string): RequestHandler =>
      (_req, _res, next) => {
        order.push(name);
        next();
      };
    const boom: RequestHandler = () => {
      throw notFound();
    };
    const ok = await request(build(compose(mark("a"), mark("b")))).get("/x/1");
    expect(ok.status).toBe(200);
    expect(order).toEqual(["a", "b"]);

    order.length = 0;
    const cut = await request(build(compose(mark("a"), boom, mark("c")))).get("/x/1");
    expect(cut.status).toBe(404);
    expect(order).toEqual(["a"]);
  });
});
