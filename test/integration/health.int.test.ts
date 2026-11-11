import { pino } from "pino";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";

describe("arnes de integracion · Supertest sobre createApp", () => {
  const app = createApp({
    env: { NODE_ENV: "test", CORS_ORIGINS: [] },
    logger: pino({ level: "silent" }),
  });

  it("GET /health responde 200 con el formato estandar", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "success", data: { status: "ok" } });
  });

  it("una ruta inexistente responde 404 en el formato estandar", async () => {
    const res = await request(app).get("/no-existe");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      status: "fail",
      message: "Recurso no encontrado",
      code: "NOT_FOUND",
    });
  });
});
