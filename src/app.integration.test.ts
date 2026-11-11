import { pino } from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "./app.js";
import type { Env } from "./config/env.js";
import { AppError } from "./shared/errors/AppError.js";
import { createRouteRegistry, listRoutes } from "./shared/http/route-registry.js";
import { catchAsync } from "./shared/utils/catchAsync.js";

const logger = pino({ level: "silent" });

function build(nodeEnv: Env["NODE_ENV"], healthChecks: Array<() => boolean> = []) {
  return createApp({
    env: { NODE_ENV: nodeEnv, CORS_ORIGINS: ["http://allowed.test"] },
    logger,
    healthChecks,
    // Rutas de prueba declaradas en el registro (como cualquier ruta real): sirven tambien en "production".
    extraRoutes: (registry) => {
      registry
        .defineRoute({
          method: "get",
          path: "/boom",
          surface: "internal",
          handler: catchAsync(async () => {
            throw new Error("secreto interno: password=123");
          }),
        })
        .defineRoute({
          method: "get",
          path: "/forbidden",
          surface: "internal",
          handler: () => {
            throw new AppError("Prohibido", 403);
          },
        })
        .defineRoute({
          method: "get",
          path: "/zod",
          surface: "internal",
          handler: catchAsync(async (req) => {
            z.object({ n: z.number() }).parse(req.query);
          }),
        })
        .defineRoute({
          method: "post",
          path: "/echo",
          surface: "internal",
          handler: (_req, res) => {
            res.json({ ok: true });
          },
        });
    },
  });
}

describe("GET /health", () => {
  it("responde 200 con el formato estandar y headers de seguridad", async () => {
    const res = await request(build("test")).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "success", data: { status: "ok" } });
    expect(typeof res.body.data.uptimeSeconds).toBe("number");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("responde 503 en formato de error si un chequeo falla", async () => {
    const res = await request(build("production", [() => false])).get("/health");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "error", message: "Servicio no disponible" });
  });

  it("aplica CORS solo a los origenes configurados", async () => {
    const app = build("test");
    const allowed = await request(app).get("/health").set("Origin", "http://allowed.test");
    const denied = await request(app).get("/health").set("Origin", "http://evil.test");
    expect(allowed.headers["access-control-allow-origin"]).toBe("http://allowed.test");
    // Sin `credentials`: ningun origen recibe permiso para mandar cookies cross-site a la API.
    expect(allowed.headers["access-control-allow-credentials"]).toBeUndefined();
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("cableado de createApp (M1-05)", () => {
  const ipApp = (hops?: number) =>
    createApp({
      env: { NODE_ENV: "test", CORS_ORIGINS: [], TRUST_PROXY_HOPS: hops },
      logger,
      extraRoutes: (registry) => {
        registry.defineRoute({
          method: "get",
          path: "/whoami-ip",
          surface: "internal",
          handler: (req, res) => {
            res.json({ ip: req.ip });
          },
        });
      },
    });

  it("trust proxy: por defecto ignora X-Forwarded-For; con 1 salto toma la IP del proxy de confianza", async () => {
    const header = "6.6.6.6, 198.51.100.9";
    const none = await request(ipApp()).get("/whoami-ip").set("X-Forwarded-For", header);
    expect(none.body.ip).not.toBe("198.51.100.9");
    expect(none.body.ip).not.toBe("6.6.6.6");
    const one = await request(ipApp(1)).get("/whoami-ip").set("X-Forwarded-For", header);
    expect(one.body.ip).toBe("198.51.100.9");
  });

  it("una ruta de panel sin dependencias de seguridad no arranca (falla cerrado)", () => {
    expect(() =>
      createApp({
        env: { NODE_ENV: "test", CORS_ORIGINS: [] },
        logger,
        extraRoutes: (registry) => {
          registry.defineRoute({
            method: "get",
            path: "/api/v1/leads",
            surface: "panel",
            handler: (_req, res) => {
              res.json({});
            },
          });
        },
      }),
    ).toThrow(/authenticate/);
  });

  it("el registro de la app incluye /health y lo expone a la suite de aislamiento", () => {
    const registry = createRouteRegistry();
    createApp({ env: { NODE_ENV: "test", CORS_ORIGINS: [] }, logger, registry });
    expect(listRoutes(registry)).toEqual([
      expect.objectContaining({ method: "get", path: "/health", surface: "internal" }),
    ]);
  });
});

describe("rutas inexistentes", () => {
  it("responde 404 en el formato estandar", async () => {
    const res = await request(build("test")).get("/no-existe");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      status: "fail",
      message: "Recurso no encontrado",
      code: "NOT_FOUND",
    });
  });
});

describe("errores en handlers", () => {
  it("un error no controlado responde 500 y en produccion no filtra stack ni mensaje", async () => {
    const res = await request(build("production")).get("/boom");
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ status: "error", message: "Error interno del servidor" });
    expect(JSON.stringify(res.body)).not.toContain("secreto");
  });

  it("solo en development incluye el stack para depurar; en test nunca", async () => {
    const dev = await request(build("development")).get("/boom");
    expect(dev.status).toBe(500);
    expect(dev.body.status).toBe("error");
    expect(typeof dev.body.stack).toBe("string");
    const test = await request(build("test")).get("/boom");
    expect(test.status).toBe(500);
    expect(test.body).toEqual({ status: "error", message: "Error interno del servidor" });
  });

  it("un AppError conserva su codigo y mensaje", async () => {
    const res = await request(build("production")).get("/forbidden");
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ status: "fail", message: "Prohibido" });
  });

  // M1-07 (hallazgo M-3): la validacion fallida es 422 (L01), no 400; 400 queda para JSON malformado.
  it("un ZodError responde 422 con el detalle por campo", async () => {
    const res = await request(build("production")).get("/zod");
    expect(res.status).toBe(422);
    expect(res.body.status).toBe("fail");
    expect(res.body.errors).toEqual([expect.objectContaining({ field: "n" })]);
  });

  it("un JSON malformado responde 400 en el formato estandar", async () => {
    const res = await request(build("production"))
      .post("/echo")
      .set("Content-Type", "application/json")
      .send("{malformado");
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: "fail", message: "Solicitud invalida" });
  });
});
