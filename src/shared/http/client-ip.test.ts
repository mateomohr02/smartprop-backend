import type { Request } from "express";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../clock/index.js";
import {
  CLIENT_IP_HEADERS,
  createClientIpResolver,
  signClientIp,
  type ClientIpResolver,
} from "./client-ip.js";

/** Claves de prueba armadas en runtime (no son secretos reales). */
const KEY = "k1".repeat(20);
const PREVIOUS = "k0".repeat(20);
const OTHER = "kx".repeat(20);
const SOCKET_IP = "10.0.0.9";
const VISITOR = "203.0.113.5";

const clock = new FakeClock("2026-11-11T12:00:00Z");
const nowSeconds = (): number => Math.floor(clock.now().getTime() / 1000);

function fakeRequest(headers: Record<string, string>): Request {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { ip: SOCKET_IP, get: (name: string) => lower[name.toLowerCase()] } as unknown as Request;
}

function signed(
  options: { key?: string; ip?: string; ts?: number; sig?: string } = {},
): Record<string, string> {
  const ip = options.ip ?? VISITOR;
  const ts = options.ts ?? nowSeconds();
  return {
    [CLIENT_IP_HEADERS.ip]: ip,
    [CLIENT_IP_HEADERS.ts]: String(ts),
    [CLIENT_IP_HEADERS.sig]: options.sig ?? signClientIp(options.key ?? KEY, ip, ts),
  };
}

describe("IP firmada por el servidor de SmartProp (X-SP-Client-*)", () => {
  const resolve: ClientIpResolver = createClientIpResolver({ secrets: [KEY], clock });

  it("firma valida: usa la IP firmada (v4 y v6)", () => {
    expect(resolve(fakeRequest(signed()))).toBe(VISITOR);
    expect(resolve(fakeRequest(signed({ ip: "2001:db8::1" })))).toBe("2001:db8::1");
  });

  it("la firma es hex(HMAC-SHA256(clave, `${ip}\\n${ts}`)) y distingue mayusculas/minusculas del hex", () => {
    const ts = nowSeconds();
    const upper = signClientIp(KEY, VISITOR, ts).toUpperCase();
    expect(resolve(fakeRequest(signed({ ts, sig: upper })))).toBe(VISITOR);
    expect(signClientIp(KEY, VISITOR, ts)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("ausente (ninguno, o falta alguno de los tres): cae a req.ip sin error", () => {
    expect(resolve(fakeRequest({}))).toBe(SOCKET_IP);
    for (const missing of Object.values(CLIENT_IP_HEADERS)) {
      const headers = signed();
      delete headers[missing];
      expect(resolve(fakeRequest(headers)), missing).toBe(SOCKET_IP);
    }
  });

  it("firma invalida (clave ajena, IP o ts cambiados, basura): cae a req.ip", () => {
    const ts = nowSeconds();
    expect(resolve(fakeRequest(signed({ key: OTHER })))).toBe(SOCKET_IP);
    // La firma de otra IP no sirve para declarar esta.
    const forgedIp = signed({ ip: VISITOR, sig: signClientIp(KEY, "198.51.100.1", ts) });
    expect(resolve(fakeRequest(forgedIp))).toBe(SOCKET_IP);
    expect(resolve(fakeRequest(signed({ ts, sig: signClientIp(KEY, VISITOR, ts + 1) })))).toBe(
      SOCKET_IP,
    );
    for (const sig of ["", "zz".repeat(32), "ab".repeat(31), "ab".repeat(33), "no es hex"]) {
      expect(resolve(fakeRequest(signed({ sig }))), sig).toBe(SOCKET_IP);
    }
  });

  it("IP que no es una IP (aunque la firma sea valida): cae a req.ip", () => {
    for (const ip of ["not-an-ip", "999.1.1.1", "1.2.3.4, 5.6.7.8", "x".repeat(60), "' OR 1=1"]) {
      expect(resolve(fakeRequest(signed({ ip }))), ip).toBe(SOCKET_IP);
    }
  });

  it("ventana de +-60 s: dentro pasa, fuera (vencida o del futuro) cae a req.ip", () => {
    const now = nowSeconds();
    for (const offset of [-60, -1, 0, 1, 60]) {
      expect(resolve(fakeRequest(signed({ ts: now + offset }))), `${offset}`).toBe(VISITOR);
    }
    for (const offset of [-61, -3600, 61, 3600]) {
      expect(resolve(fakeRequest(signed({ ts: now + offset }))), `${offset}`).toBe(SOCKET_IP);
    }
    for (const ts of ["abc", "-5", "1.5", "9".repeat(20)]) {
      const headers = { ...signed(), [CLIENT_IP_HEADERS.ts]: ts };
      expect(resolve(fakeRequest(headers)), ts).toBe(SOCKET_IP);
    }
  });

  it("la ventana sigue al reloj inyectado", () => {
    const local = new FakeClock("2026-11-11T12:00:00Z");
    const resolver = createClientIpResolver({ secrets: [KEY], clock: local });
    const headers = signed({ ts: Math.floor(local.now().getTime() / 1000) });
    expect(resolver(fakeRequest(headers))).toBe(VISITOR);
    local.advance(61_000);
    expect(resolver(fakeRequest(headers))).toBe(SOCKET_IP);
  });

  it("rotacion: la clave anterior solo verifica; una clave que no esta en la lista no sirve", () => {
    const rotating = createClientIpResolver({ secrets: [KEY, PREVIOUS], clock });
    expect(rotating(fakeRequest(signed({ key: KEY })))).toBe(VISITOR);
    expect(rotating(fakeRequest(signed({ key: PREVIOUS })))).toBe(VISITOR);
    expect(rotating(fakeRequest(signed({ key: OTHER })))).toBe(SOCKET_IP);
    // Tras la rotacion completa, la anterior deja de valer.
    expect(resolve(fakeRequest(signed({ key: PREVIOUS })))).toBe(SOCKET_IP);
  });

  it("sin claves configuradas nunca acepta los headers", () => {
    const none = createClientIpResolver({ secrets: [], clock });
    expect(none(fakeRequest(signed()))).toBe(SOCKET_IP);
  });

  it("rechaza claves cortas", () => {
    expect(() => createClientIpResolver({ secrets: ["corta"], clock })).toThrow();
  });

  it("X-Forwarded-For no interviene: el resolver solo mira los tres headers firmados", () => {
    const headers = { ...signed({ key: OTHER }), "X-Forwarded-For": VISITOR };
    expect(resolve(fakeRequest(headers))).toBe(SOCKET_IP);
  });
});
