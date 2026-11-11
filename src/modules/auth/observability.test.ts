import type { Request } from "express";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../shared/clock/index.js";
import { createClientIpResolver, signClientIp } from "../../shared/http/client-ip.js";
import { createAuthObservability, MAX_TRACKED_USERS, observeClientIp } from "./observability.js";

/** Valores armados en runtime (no son secretos reales). */
const SECRET = "k".repeat(40);
const NOW = "2026-11-11T12:00:00Z";
const nowSeconds = Math.floor(new Date(NOW).getTime() / 1000);

function fakeRequest(headers: Record<string, string>, ip = "10.0.0.1"): Request {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { ip, get: (name: string) => lower[name.toLowerCase()] } as unknown as Request;
}

describe("contadores de observabilidad de auth (sin datos personales)", () => {
  it("refresh.race: cuenta el total y por usuario, ordenado de mayor a menor", () => {
    const obs = createAuthObservability();
    obs.recordRefreshRace("user-1");
    obs.recordRefreshRace("user-2");
    obs.recordRefreshRace("user-2");
    expect(obs.snapshot()).toEqual({
      refreshRaceTotal: 3,
      refreshRaceByUser: [
        { userId: "user-2", count: 2 },
        { userId: "user-1", count: 1 },
      ],
      refreshRaceUntracked: 0,
      invalidClientIpHeadersTotal: 0,
    });
  });

  it("acota la memoria: pasado el tope de usuarios distintos solo suma al total", () => {
    const obs = createAuthObservability();
    for (let i = 0; i < MAX_TRACKED_USERS + 5; i += 1) obs.recordRefreshRace(`user-${i}`);
    obs.recordRefreshRace("user-0"); // uno ya seguido sigue contando
    const snapshot = obs.snapshot();
    expect(snapshot.refreshRaceByUser).toHaveLength(MAX_TRACKED_USERS);
    expect(snapshot.refreshRaceUntracked).toBe(5);
    expect(snapshot.refreshRaceTotal).toBe(MAX_TRACKED_USERS + 6);
    expect(snapshot.refreshRaceByUser[0]).toEqual({ userId: "user-0", count: 2 });
  });

  it("el log es de nivel info, solo con el evento y el total (sin ids, IP ni cabeceras) y no se repite en cada hecho", () => {
    const lines: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const obs = createAuthObservability({
      info: (fields, message) => lines.push({ fields, message }),
    });
    for (let i = 0; i < 250; i += 1) {
      obs.recordRefreshRace(`user-${i % 3}`);
      obs.recordInvalidClientIpHeaders();
    }
    // Primer hecho y cada 100: 1, 100, 200 de cada tipo.
    expect(lines).toHaveLength(6);
    for (const line of lines) {
      expect(Object.keys(line.fields).sort()).toEqual(["event", "total"]);
      expect(JSON.stringify(line)).not.toMatch(/user-|10\.0\.0\.|sig|ts/i);
    }
    expect(lines.map((line) => line.fields.event)).toContain("refresh.race");
    expect(lines.map((line) => line.fields.event)).toContain("clientip.invalid_headers");
  });
});

describe("observeClientIp · cabeceras X-SP-Client-* presentes pero invalidas", () => {
  const clock = new FakeClock(NOW);
  const build = () => {
    const obs = createAuthObservability();
    const resolve = observeClientIp(createClientIpResolver({ secrets: [SECRET], clock }), obs);
    return { obs, resolve };
  };
  const signed = (ip: string, ts = nowSeconds, secret = SECRET) => ({
    "X-SP-Client-Ip": ip,
    "X-SP-Client-Ts": String(ts),
    "X-SP-Client-Sig": signClientIp(secret, ip, ts),
  });

  it("valido: devuelve la IP firmada y no cuenta", () => {
    const { obs, resolve } = build();
    expect(resolve(fakeRequest(signed("203.0.113.9")))).toBe("203.0.113.9");
    expect(obs.snapshot().invalidClientIpHeadersTotal).toBe(0);
  });

  it("sin cabeceras: usa la IP de la conexion y no cuenta", () => {
    const { obs, resolve } = build();
    expect(resolve(fakeRequest({}))).toBe("10.0.0.1");
    expect(obs.snapshot().invalidClientIpHeadersTotal).toBe(0);
  });

  it("firma incorrecta, vencida, IP invalida o cabeceras incompletas: no cambia el resultado y cuenta", () => {
    const { obs, resolve } = build();
    const wrongKey = signed("203.0.113.9", nowSeconds, "z".repeat(40));
    const expired = signed("203.0.113.9", nowSeconds - 3600);
    const badIp = { ...signed("203.0.113.9"), "X-SP-Client-Ip": "no-es-una-ip" };
    const incomplete = { "X-SP-Client-Ip": "203.0.113.9" };
    for (const headers of [wrongKey, expired, badIp, incomplete]) {
      expect(resolve(fakeRequest(headers))).toBe("10.0.0.1");
    }
    expect(obs.snapshot().invalidClientIpHeadersTotal).toBe(4);
  });

  it("cuenta una sola vez por pedido aunque la ruta tenga varios limites por IP", () => {
    const { obs, resolve } = build();
    const req = fakeRequest(signed("203.0.113.9", nowSeconds, "z".repeat(40)));
    resolve(req);
    resolve(req);
    expect(obs.snapshot().invalidClientIpHeadersTotal).toBe(1);
  });
});
