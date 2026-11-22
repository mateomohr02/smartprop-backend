import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  startMetricsPanelWorld,
  type MetricsPanelWorld,
} from "../../test-utils/metrics-panel-world.js";

/**
 * `GET /listings` agrega visitas EN VIVO del crudo (tiempo real): tiene los mismos limites de lectura de sesion que
 * `/metrics/*` (`readPerTenantPerMinute`, `readPerUserPerMinute`), con contadores propios, por usuario de la sesion y por
 * inmobiliaria: ningun otro usuario ni tenant los gasta. Aca el tope por usuario es 5 para poder agotarlo.
 */
describe("limite de lecturas del listado de publicaciones", () => {
  let w: MetricsPanelWorld;

  beforeAll(async () => {
    w = await startMetricsPanelWorld({
      partitions: { from: "2026-11-01", to: "2026-11-20" },
      metrics: { readPerUserPerMinute: 5, readPerTenantPerMinute: 8 },
    });
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });

  it("al pasar el limite por usuario responde 429; otro usuario, otra inmobiliaria y las metricas siguen respondiendo", async () => {
    for (let i = 0; i < 5; i += 1) {
      expect((await w.get("ownerA", "/api/v1/listings")).status, `lectura ${String(i + 1)}`).toBe(
        200,
      );
    }
    const limited = await w.get("ownerA", "/api/v1/listings");
    expect(limited.status).toBe(429);
    expect(JSON.stringify(limited.body)).not.toContain(w.tenantId.a);
    // El contador es del usuario de la sesion: otro usuario de A (hasta el tope por inmobiliaria), B y las metricas no lo notan.
    expect((await w.get("adminA", "/api/v1/listings")).status).toBe(200);
    expect((await w.get("ownerB", "/api/v1/listings")).status).toBe(200);
    expect((await w.get("ownerA", "/api/v1/metrics/overview?preset=last_7_days")).status).toBe(200);
  });

  it("el tope por inmobiliaria suma a todos sus usuarios (8 por minuto aca) y no toca a B", async () => {
    // A ya gasto lecturas en la prueba anterior (el contador de la inmobiliaria sigue en la misma ventana): con otro usuario
    // seguimos hasta agotar el tope de la inmobiliaria.
    let status = 200;
    for (let i = 0; i < 10 && status === 200; i += 1) {
      status = (await w.get("agentA", "/api/v1/listings")).status;
    }
    expect(status).toBe(429);
    expect((await w.get("ownerB", "/api/v1/listings")).status).toBe(200);
  });

  it("sin la sesion es 401 (el limite es por sesion, no por IP)", async () => {
    const res = await w.get("inactiveA", "/api/v1/listings");
    expect(res.status).toBe(401);
  });
});
