import express, { type Express } from "express";
import { pino } from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../../app.js";
import { AppError } from "../errors/AppError.js";
import type { ErrorRecorder, RecordErrorInput } from "../errorlog/errorlog.service.js";
import { RateLimitedError } from "../ratelimit/rateLimit.middleware.js";
import {
  createErrorHandler,
  notFoundHandler,
  routeOf,
  type ErrorHandlerOptions,
} from "./errorHandler.js";

const SECRET = "marcador.prueba@example.com password=ClaveDePrueba#9981";

function build(options: {
  nodeEnv?: "development" | "production" | "test";
  recorder?: ErrorRecorder;
  handler?: Partial<ErrorHandlerOptions>;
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
  app.get("/named/:n", (req) => {
    throw Object.assign(new Error("x"), { name: `Err${req.params.n}` });
  });
  app.get("/db", () => {
    throw Object.assign(new Error('invalid input syntax for type uuid: "juan.perez"'), {
      name: "SequelizeDatabaseError",
      parent: { code: "22P02", table: "User", column: "id", detail: "juan.perez" },
    });
  });
  app.get("/forbidden", () => {
    throw new AppError("Prohibido", 403);
  });
  app.use(notFoundHandler);
  app.use(
    createErrorHandler({
      nodeEnv: options.nodeEnv,
      errorLog: options.recorder,
      ...options.handler,
    }),
  );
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

  it("responde SIN esperar la escritura: un registro que nunca termina no demora la respuesta", async () => {
    const rec = recorder("hangs");
    const started = Date.now();
    const res = await request(build({ recorder: rec })).get("/boom/1");
    expect(res.status).toBe(500);
    expect(rec.calls).toHaveLength(1); // se inicio, pero nadie lo espera
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("un registrador que lanza de forma sincrona tampoco cambia la respuesta", async () => {
    const throwing: ErrorRecorder = {
      recordError() {
        throw new Error("explota");
      },
    };
    const res = await request(build({ recorder: throwing })).get("/boom/1");
    expect(res.status).toBe(500);
  });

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

describe("createErrorHandler · dedupe y topes del registro (hallazgo 7)", () => {
  it("el mismo error repetido se escribe una vez por ventana y por proceso", async () => {
    const rec = recorder();
    let now = new Date("2026-11-11T12:00:00Z");
    const app = build({
      recorder: rec,
      handler: { clock: { now: () => now }, recordDedupeMs: 60_000 },
    });
    for (let i = 0; i < 5; i += 1) await request(app).get(`/boom/${i}`);
    expect(rec.calls).toHaveLength(1);

    now = new Date(now.getTime() + 59_999);
    await request(app).get("/boom/9");
    expect(rec.calls).toHaveLength(1);
    now = new Date(now.getTime() + 1);
    await request(app).get("/boom/9");
    expect(rec.calls).toHaveLength(2);
  });

  it("errores distintos no se deduplican entre si", async () => {
    const rec = recorder();
    const app = build({ recorder: rec });
    await request(app).get("/boom/1");
    await request(app).get("/non-error");
    await request(app).get("/db");
    expect(rec.calls).toHaveLength(3);
  });

  it("tope de fingerprints distintos por tenant y por hora", async () => {
    const rec = recorder();
    let now = new Date("2026-11-11T12:00:00Z");
    const app = build({
      recorder: rec,
      handler: { clock: { now: () => now }, maxFingerprintsPerTenantPerHour: 5 },
    });
    for (let i = 0; i < 200; i += 1) await request(app).get(`/named/${i}`);
    expect(rec.calls).toHaveLength(5);
    // Pasada la hora, la ventana se reinicia.
    now = new Date(now.getTime() + 3_600_000);
    await request(app).get("/named/999");
    expect(rec.calls).toHaveLength(6);
  });

  it("un atacante que varia la URL de una ruta inexistente genera un solo fingerprint", async () => {
    const rec = recorder();
    const app = express();
    app.use(() => {
      throw new TypeError("boom");
    });
    app.use(createErrorHandler({ errorLog: rec, recordDedupeMs: 0 }));
    for (let i = 0; i < 50; i += 1) await request(app).get(`/api/x${i}/y/${i * 7919}`);
    const routes = new Set(rec.calls.map((call) => call.route));
    expect(routes.size).toBe(1);
    expect([...routes][0]).toBe("/api/*");
  });

  it("routeOf: patron, prefijo de montaje sin valores variables y rutas sin patron", () => {
    const fake = (originalUrl: string, path?: string) =>
      ({
        originalUrl,
        route: path ? { path } : undefined,
      }) as Parameters<typeof routeOf>[0];
    expect(routeOf(fake("/properties/123?x=1", "/properties/:id"))).toBe("/properties/:id");
    expect(routeOf(fake("/v1/acme99/items/5", "/:id"))).toBe("/v1/:param/items/:id");
    expect(routeOf(fake("/v1/Acme_Corp/items", "/items"))).toBe("/v1/:param/items");
    expect(routeOf(fake("/properties/abc123"))).toBe("/properties/*");
    expect(routeOf(fake("/Mixed-Case9/x"))).toBe("/:param/*");
    expect(routeOf(fake("/"))).toBe("/*");
  });

  it("un error de base de datos se registra solo con SQLSTATE, tabla y columna", async () => {
    const rec = recorder();
    const res = await request(build({ recorder: rec })).get("/db");
    expect(res.status).toBe(500);
    expect(rec.calls[0]).toMatchObject({
      errorType: "SequelizeDatabaseError",
      message: "database error SQLSTATE 22P02 table=User column=id",
    });
    expect(JSON.stringify(rec.calls[0])).not.toContain("juan.perez");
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
