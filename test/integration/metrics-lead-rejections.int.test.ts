import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FAKE_TURNSTILE_TOKENS } from "../../src/integrations/turnstile/index.js";
import {
  createRejectionRecorder,
  type RejectionRecorder,
  type RejectionSink,
} from "../../src/modules/metrics/metrics.rejections.js";
import { startLeadsWorld, type LeadsWorld } from "../../test-utils/leads-world.js";

/**
 * Rechazos del formulario de leads -> `MetricRejection` (M6-03, L03, D3): honeypot, Turnstile invalido y los limites de
 * velocidad por visitante y por contacto. El rechazo por velocidad responde 429 y su transaccion hace ROLLBACK, por eso se
 * cuenta por el acumulador con descarga propia (una transaccion por tenant). Postgres real con RLS, Turnstile FALSO.
 */
describe("rechazos del formulario de leads en MetricRejection (M6-03)", () => {
  let world: LeadsWorld;
  let recorder: RejectionRecorder;
  const lazy: { sink: RejectionSink | null } = { sink: null };

  beforeAll(async () => {
    world = await startLeadsWorld({
      config: { visitorIpPerHour: 2, contactPerHour: 2 },
      security: {
        metrics: {
          rejections: { record: (tenantId, reason) => lazy.sink?.record(tenantId, reason) },
        },
      },
    });
    recorder = createRejectionRecorder({
      sequelize: world.h.sequelize,
      clock: world.h.clock,
      // El temporizador queda fuera de juego: la prueba descarga de forma explicita.
      flushIntervalMs: 3_600_000,
    });
    lazy.sink = recorder;
  }, 240_000);
  beforeEach(async () => {
    await recorder.flush();
    await world.reset();
    await world.q(`DELETE FROM "MetricRejection"`);
  });
  afterAll(async () => {
    recorder?.stop();
    await world?.close();
  });

  const rejections = (tenant: "a" | "b") =>
    world.q<{ reason: string; layer: number | null; count: number; day: string }>(
      `SELECT "reason", "layer", "count", "day"::text AS day FROM "MetricRejection" WHERE "tenantId" = $1 ORDER BY "reason"`,
      [world.tenantId[tenant]],
    );

  it("honeypot: se cuenta lead_honeypot en el dia UTC del reloj, sin capa, y la respuesta sigue siendo la simulada de exito", async () => {
    const res = await world.submit("a", { website: "http://spam.example" });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ received: true });
    await recorder.flush();
    expect(await rejections("a")).toEqual([
      { reason: "lead_honeypot", layer: null, count: 1, day: "2026-11-11" },
    ]);
    expect(await rejections("b")).toEqual([]);
  });

  it("Turnstile invalido o ausente: lead_turnstile; valido y Cloudflare caido (503): no se cuentan", async () => {
    expect(
      (await world.submit("a", { turnstileToken: FAKE_TURNSTILE_TOKENS.invalid })).status,
    ).toBe(200);
    expect((await world.submit("a", { turnstileToken: undefined })).status).toBe(200);
    expect(
      (await world.submit("a", { turnstileToken: FAKE_TURNSTILE_TOKENS.unavailable })).status,
    ).toBe(503);
    expect((await world.submit("a", {})).status).toBe(201);
    await recorder.flush();
    expect(await rejections("a")).toEqual([
      { reason: "lead_turnstile", layer: null, count: 2, day: "2026-11-11" },
    ]);
  });

  it("limite por visitante (429): se cuenta aunque la transaccion del pedido haga rollback", async () => {
    const ip = "203.0.113.50";
    expect((await world.submit("a", { email: "uno@example.com" }, { clientIp: ip })).status).toBe(
      201,
    );
    expect((await world.submit("a", { email: "dos@example.com" }, { clientIp: ip })).status).toBe(
      201,
    );
    const blocked = await world.submit("a", { email: "tres@example.com" }, { clientIp: ip });
    expect(blocked.status).toBe(429);
    await recorder.flush();
    expect(await rejections("a")).toEqual([
      { reason: "lead_rate_limited", layer: null, count: 1, day: "2026-11-11" },
    ]);
    // El pedido rechazado no dejo nada (ni lead ni contacto): lo cuenta solo el contador.
    const leads = await world.q<{ n: string }>(
      `SELECT count(*) AS n FROM "Lead" WHERE "tenantId" = $1`,
      [world.tenantId.a],
    );
    expect(Number(leads[0]!.n)).toBe(2);
  });

  it("limite por contacto (mismo email, otra IP): tambien cuenta lead_rate_limited", async () => {
    const email = "repetido@example.com";
    expect((await world.submit("a", { email })).status).toBe(201);
    expect((await world.submit("a", { email })).status).toBe(201);
    expect((await world.submit("a", { email })).status).toBe(429);
    await recorder.flush();
    expect((await rejections("a")).map((r) => [r.reason, r.count])).toEqual([
      ["lead_rate_limited", 1],
    ]);
  });

  it("acumula por tenant, dia y motivo; descargar dos veces no duplica; los tenants no se mezclan", async () => {
    for (let i = 0; i < 3; i += 1) await world.submit("a", { website: "x" });
    await world.submit("b", { website: "x" });
    await recorder.flush();
    await recorder.flush();
    await world.submit("a", { website: "x" });
    await recorder.flush();
    expect((await rejections("a")).map((r) => [r.reason, r.count])).toEqual([["lead_honeypot", 4]]);
    expect((await rejections("b")).map((r) => [r.reason, r.count])).toEqual([["lead_honeypot", 1]]);
    // El dia sale del reloj inyectado: al pasar la medianoche UTC se abre otra fila.
    world.h.clock.set("2026-11-12T00:00:01Z");
    await world.submit("a", { website: "x" });
    await recorder.flush();
    expect((await rejections("a")).map((r) => [r.day, r.count])).toEqual([
      ["2026-11-11", 4],
      ["2026-11-12", 1],
    ]);
  });

  it("un fallo de la base no rompe el pedido ni la descarga; el conteo queda para reintentar", async () => {
    recorder.record(randomUUID(), "lead_honeypot"); // tenant inexistente: la escritura falla (FK)
    await expect(recorder.flush()).resolves.toBeUndefined();
    // Una descarga posterior de un tenant valido sigue funcionando.
    recorder.record(world.tenantId.a, "lead_honeypot");
    await recorder.flush();
    expect((await rejections("a")).map((r) => r.count)).toEqual([1]);
  });

  it("no guarda ningun dato del visitante: solo tenant, dia, motivo y contador", async () => {
    await world.submit(
      "a",
      { website: "x", email: "persona@example.com" },
      { clientIp: "203.0.113.99" },
    );
    await recorder.flush();
    const columns = await world.q<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'MetricRejection' ORDER BY 1`,
    );
    expect(columns.map((c) => c.column_name)).toEqual([
      "count",
      "createdAt",
      "day",
      "id",
      "layer",
      "reason",
      "tenantId",
      "updatedAt",
    ]);
    const dump = JSON.stringify(await world.q(`SELECT * FROM "MetricRejection"`));
    expect(dump).not.toMatch(/persona@example\.com|203\.0\.113\.99/);
  });
});
