import express, { type Express } from "express";
import { pino } from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../../app.js";
import { AppError } from "../errors/AppError.js";
import type { ErrorRecorder, RecordErrorInput } from "../errorlog/errorlog.service.js";
import { RateLimitedError } from "../ratelimit/rateLimit.middleware.js";
import { createErrorHandler, notFoundHandler } from "./errorHandler.js";

const SECRET = "marcador.prueba@example.com password=ClaveDePrueba#9981";

function build(options: {
  nodeEnv?: "development" | "production" | "test";
  recorder?: ErrorRecorder;
}): Express {
  const app = express();
  app.get("/boom/:id", () => {
    throw new TypeError(SECRET);
  });
  app.get("/app5xx", () => {
    throw new AppError(`detalle interno ${SECRET}`, 502, [{ field: "x", message: SECRET }]);
  });
  app.get("/unavailable", () => {
    throw new AppError("Servicio no disponible", 503);
  });
  app.get("/non-error", () => {
    throw "cadena suelta";
  });
  app.get("/zod", () => {
    z.object({ n: z.number(), s: z.string() }).parse({});
  });
  app.get("/limited", () => {
    throw new RateLimitedError(42);
  });
  app.get("/forbidden", () => {
    throw new AppError("Prohibido", 403);
  });
  app.use(notFoundHandler);
  app.use(createErrorHandler({ nodeEnv: options.nodeEnv, errorLog: options.recorder }));
  return app;
}

function recorder(
  behavior: "ok" | "throws" | "hangs" = "ok",
): ErrorRecorder & { calls: RecordErrorInput[] } {
  const calls: RecordErrorInput[] = [];
  return {
    calls,
    recordError(input) {
      calls.push(input);
      if (behavior === "throws") return Promise.reject(new Error("db caida"));
      if (behavior === "hangs") return new Promise(() => undefined);
      return Promise.resolve({ recorded: true, shouldAlert: false });
    },
  };
}

describe("createErrorHandler · 5xx", () => {
  it("responde mensaje generico sin stack ni datos, en production y en test", async () => {
    for (const nodeEnv of ["production", "test"] as const) {
      const res = await request(build({ nodeEnv })).get("/boom/1");
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ status: "error", message: "Error interno del servidor" });
    }
  });

  it("solo expone el stack con NODE_ENV=development", async () => {
    const res = await request(build({ nodeEnv: "development" })).get("/boom/1");
    expect(typeof res.body.stack).toBe("string");
    const sinEnv = await request(build({})).get("/boom/1");
    expect(sinEnv.body.stack).toBeUndefined();
  });

  it("un AppError 5xx tambien es generico (mensaje y errors), salvo los mensajes fijos permitidos", async () => {
    const app = build({ nodeEnv: "production" });
    const generic = await request(app).get("/app5xx");
    expect(generic.status).toBe(502);
    expect(generic.body).toEqual({ status: "error", message: "Error interno del servidor" });
    const allowed = await request(app).get("/unavailable");
    expect(allowed.status).toBe(503);
    expect(allowed.body).toEqual({ status: "error", message: "Servicio no disponible" });
  });

  it("registra el error con datos ya acotados: tipo, ruta con patron, metodo, sin tenant", async () => {
    const rec = recorder();
    const res = await request(build({ nodeEnv: "production", recorder: rec })).get("/boom/123");
    expect(res.status).toBe(500);
    expect(rec.calls).toHaveLength(1);
    expect(rec.calls[0]).toMatchObject({
      source: "api",
      errorType: "TypeError",
      route: "/boom/:id",
      method: "GET",
      tenantId: null,
    });
  });

  it("registra errores no estandar sin romper", async () => {
    const rec = recorder();
    const res = await request(build({ recorder: rec })).get("/non-error");
    expect(res.status).toBe(500);
    expect(rec.calls[0]).toMatchObject({ errorType: "unknown", message: "Error no estandar" });
  });

  it("no registra los 4xx", async () => {
    const rec = recorder();
    const app = build({ recorder: rec });
    await request(app).get("/forbidden");
    await request(app).get("/zod");
    await request(app).get("/no-existe");
    expect(rec.calls).toHaveLength(0);
  });

  it("un fallo del registro no cambia la respuesta", async () => {
    const res = await request(build({ nodeEnv: "production", recorder: recorder("throws") })).get(
      "/boom/1",
    );
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ status: "error", message: "Error interno del servidor" });
  });

  it("si el registro se cuelga, responde igual tras el tiempo maximo", async () => {
    const started = Date.now();
    const res = await request(build({ recorder: recorder("hangs") })).get("/boom/1");
    expect(res.status).toBe(500);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 10_000);

  it("el log de pino de la app lleva solo tipo y ruta, nunca el mensaje ni la query", async () => {
    const logs: string[] = [];
    const logger = pino({ level: "info" }, { write: (line: string) => void logs.push(line) });
    const app = createApp({
      env: { NODE_ENV: "production", CORS_ORIGINS: [] },
      logger,
      registerRoutes: (server) => {
        server.get("/boom/:id", () => {
          throw new TypeError(SECRET);
        });
      },
    });
    await request(app).get("/boom/123?email=x@example.com");
    const joined = logs.join(" ");
    expect(joined).toContain("TypeError");
    expect(joined).toContain("/boom/:id");
    expect(joined).not.toContain("marcador.prueba");
    expect(joined).not.toContain("ClaveDePrueba");
    expect(joined).not.toContain("x@example.com");
  });
});

describe("createErrorHandler · 4xx", () => {
  it("ZodError responde 422 con el detalle por campo y code VALIDATION_ERROR", async () => {
    const res = await request(build({ nodeEnv: "production" })).get("/zod");
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({
      status: "fail",
      message: "Datos invalidos",
      code: "VALIDATION_ERROR",
    });
    expect(res.body.errors.map((e: { field: string }) => e.field).sort()).toEqual(["n", "s"]);
  });

  it("un AppError 4xx conserva mensaje y status", async () => {
    const res = await request(build({})).get("/forbidden");
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ status: "fail", message: "Prohibido" });
  });

  it("RateLimitedError responde 429 con code RATE_LIMITED y Retry-After", async () => {
    const res = await request(build({})).get("/limited");
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("42");
    expect(res.body).toMatchObject({ status: "fail", code: "RATE_LIMITED" });
  });
});
