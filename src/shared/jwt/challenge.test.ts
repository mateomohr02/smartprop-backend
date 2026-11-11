import { describe, expect, it } from "vitest";
import { FakeClock } from "../clock/index.js";
import { createChallengeService } from "./challenge.js";
import { createJwtService } from "./jwt.js";

const SECRET = "s".repeat(40);
const OTHER = "o".repeat(40);
const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function setup(secrets: string[] = [SECRET]) {
  const clock = new FakeClock("2026-11-11T12:00:00Z");
  return { clock, service: createChallengeService({ secrets, ttlSeconds: 300, clock }) };
}

describe("desafio de 2FA", () => {
  it("emite y verifica el desafio de un usuario; vence a los 300 s", () => {
    const { service, clock } = setup();
    const issued = service.issue(USER);
    expect(issued.maxAgeSeconds).toBe(300);
    expect(service.verify(issued.value)).toBe(USER);
    clock.advance(299_000);
    expect(service.verify(issued.value)).toBe(USER);
    clock.advance(1_000);
    expect(service.verify(issued.value)).toBeNull();
  });

  it("rechaza firma ajena, usuario cambiado, vencimiento extendido y basura", () => {
    const { service } = setup();
    const { value } = service.issue(USER);
    const [id, exp, sig] = value.split(".") as [string, string, string];
    expect(setup([OTHER]).service.verify(value)).toBeNull();
    expect(service.verify(`bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.${exp}.${sig}`)).toBeNull();
    expect(service.verify(`${id}.${Number(exp) + 3600}.${sig}`)).toBeNull();
    expect(service.verify(`${id}.${exp}.${sig.slice(0, -1)}A`)).toBeNull();
    for (const junk of [
      "",
      "a",
      "a.b.c",
      `${id}.${exp}`,
      "x".repeat(300),
      `${id}.${exp}.${sig}.x`,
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
    expect(service.verify(old)).toBe(USER);
    expect(setup([OTHER]).service.verify(service.issue(USER).value)).toBeNull();
  });

  it("exige secretos de 32+ caracteres", () => {
    const clock = new FakeClock();
    expect(() => createChallengeService({ secrets: [], ttlSeconds: 1, clock })).toThrow();
    expect(() => createChallengeService({ secrets: ["corto"], ttlSeconds: 1, clock })).toThrow();
  });
});
