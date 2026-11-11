import { describe, expect, it } from "vitest";
import { FakeClock } from "../clock/index.js";
import { createChallengeService } from "./challenge.js";
import { createJwtService } from "./jwt.js";

const SECRET = "s".repeat(40);
const OTHER = "o".repeat(40);
const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function setup(secrets: string[] = [SECRET], ttlSeconds = 300) {
  const clock = new FakeClock("2026-11-11T12:00:00Z");
  return { clock, service: createChallengeService({ secrets, ttlSeconds, clock }) };
}

describe("desafio de 2FA", () => {
  it("emite y verifica el desafio de un usuario; vence a los 300 s", () => {
    const { service, clock } = setup();
    const issued = service.issue(USER);
    expect(issued.maxAgeSeconds).toBe(300);
    expect(service.verify(issued.value)).toMatchObject({ userId: USER });
    clock.advance(299_000);
    expect(service.verify(issued.value)?.userId).toBe(USER);
    clock.advance(1_000);
    expect(service.verify(issued.value)).toBeNull();
  });

  it("la vida del desafio es configurable y la expone el servicio", () => {
    const { service, clock } = setup([SECRET], 90);
    expect(service.ttlSeconds).toBe(90);
    const issued = service.issue(USER);
    expect(issued.maxAgeSeconds).toBe(90);
    const verified = service.verify(issued.value)!;
    expect(verified.expiresAt - verified.issuedAt).toBe(90);
    expect(verified.issuedAt).toBe(Math.floor(clock.now().getTime() / 1000));
    clock.advance(90_000);
    expect(service.verify(issued.value)).toBeNull();
  });

  it("cada desafio lleva un nonce distinto (un solo uso por intento)", () => {
    const { service } = setup();
    const nonces = new Set(
      Array.from({ length: 50 }, () => service.verify(service.issue(USER).value)!.nonce),
    );
    expect(nonces.size).toBe(50);
    for (const nonce of nonces) expect(nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("rechaza firma ajena, usuario o nonce cambiado, vencimiento extendido y basura", () => {
    const { service } = setup();
    const { value } = service.issue(USER);
    const [id, exp, nonce, sig] = value.split(".") as [string, string, string, string];
    expect(setup([OTHER]).service.verify(value)).toBeNull();
    expect(
      service.verify(`bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.${exp}.${nonce}.${sig}`),
    ).toBeNull();
    expect(service.verify(`${id}.${Number(exp) + 3600}.${nonce}.${sig}`)).toBeNull();
    expect(service.verify(`${id}.${exp}.${"A".repeat(22)}.${sig}`)).toBeNull();
    // Cambia el ultimo caracter de la firma por OTRO distinto (con un reemplazo fijo, 1 de cada 16 firmas
    // terminaria igual y la prueba fallaria al azar).
    const flipped = `${sig.slice(0, -1)}${sig.endsWith("A") ? "E" : "A"}`;
    expect(flipped).not.toBe(sig);
    expect(service.verify(`${id}.${exp}.${nonce}.${flipped}`)).toBeNull();
    for (const junk of [
      "",
      "a",
      "a.b.c",
      `${id}.${exp}.${nonce}`,
      `${id}.${exp}.${sig}`,
      "x".repeat(300),
      `${id}.${exp}.${nonce}.${sig}.x`,
    ]) {
      expect(service.verify(junk), junk).toBeNull();
    }
    expect(service.verify(undefined as unknown as string)).toBeNull();
    expect(() => service.issue("no-uuid")).toThrow();
  });

  it("un desafio no es un access token ni al reves (claves de dominio distintas)", () => {
    const clock = new FakeClock("2026-11-11T12:00:00Z");
    const service = createChallengeService({ secrets: [SECRET], ttlSeconds: 300, clock });
    const jwt = createJwtService({ secrets: [SECRET], issuer: "iss", ttlSeconds: 900, clock });
    expect(jwt.verify(service.issue(USER).value)).toBeNull();
    const token = jwt.sign({
      sub: USER,
      tid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      role: "agent",
      sid: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    });
    expect(service.verify(token)).toBeNull();
  });

  it("rotacion de secreto: firma con el nuevo y acepta desafios del anterior", () => {
    const old = setup([OTHER]).service.issue(USER).value;
    const { service } = setup([SECRET, OTHER]);
    expect(service.verify(old)?.userId).toBe(USER);
    expect(setup([OTHER]).service.verify(service.issue(USER).value)).toBeNull();
  });

  it("exige secretos de 32+ caracteres y una vida positiva", () => {
    const clock = new FakeClock();
    expect(() => createChallengeService({ secrets: [], ttlSeconds: 1, clock })).toThrow();
    expect(() => createChallengeService({ secrets: ["corto"], ttlSeconds: 1, clock })).toThrow();
    expect(() => createChallengeService({ secrets: [SECRET], ttlSeconds: 0, clock })).toThrow();
  });
});
