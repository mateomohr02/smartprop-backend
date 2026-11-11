import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../clock/index.js";
import { createJwtService, type SessionClaims } from "./jwt.js";

const SECRET = "s".repeat(40);
const OTHER = "o".repeat(40);
const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TENANT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SESSION = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AGENT: SessionClaims = { sub: USER, tid: TENANT, role: "agent", sid: SESSION };
const ROOT: SessionClaims = { sub: USER, tid: null, role: "superadmin", sid: SESSION, mfa: true };

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const sign = (secret: string, input: string): string =>
  createHmac("sha256", secret).update(input).digest("base64url");

function setup(secrets: string[] = [SECRET], ttlSeconds = 900) {
  const clock = new FakeClock("2026-11-11T12:00:00Z");
  return { clock, jwt: createJwtService({ secrets, issuer: "iss", ttlSeconds, clock }) };
}

/** Token con payload arbitrario firmado con HS256 correcto (para probar la validacion de claims). */
function forge(payload: Record<string, unknown>, secret = SECRET): string {
  const input = `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}`;
  return `${input}.${sign(secret, input)}`;
}

describe("JWT de sesion HS256", () => {
  it("firma y verifica; el token no contiene el email ni datos personales", () => {
    const { jwt } = setup();
    const token = jwt.sign(AGENT);
    expect(jwt.verify(token)).toEqual({ ...AGENT, aud: "panel" });
    const payload = Buffer.from(token.split(".")[1]!, "base64url").toString();
    expect(Object.keys(JSON.parse(payload)).sort()).toEqual(
      ["aud", "exp", "iat", "iss", "jti", "role", "sid", "sub", "tid"].sort(),
    );
  });

  it("superadmin: exige tid nulo y mfa; el resto de los roles no puede llevar mfa", () => {
    const { jwt } = setup();
    expect(jwt.verify(jwt.sign(ROOT))).toEqual({ ...ROOT, aud: "admin" });
    expect(() => jwt.sign({ sub: USER, tid: null, role: "superadmin", sid: SESSION })).toThrow();
    expect(() =>
      jwt.sign({ sub: USER, tid: TENANT, role: "superadmin", sid: SESSION, mfa: true }),
    ).toThrow();
    expect(() => jwt.sign({ sub: USER, tid: null, role: "owner", sid: SESSION })).toThrow();
    expect(() => jwt.sign({ ...AGENT, mfa: true })).toThrow();
  });

  it("vence: valido hasta exp - 1 s, invalido en exp", () => {
    const { jwt, clock } = setup([SECRET], 900);
    const token = jwt.sign(AGENT);
    clock.advance(899_000);
    expect(jwt.verify(token)).not.toBeNull();
    clock.advance(1_000);
    expect(jwt.verify(token)).toBeNull();
  });

  it("rechaza firma ajena, token manipulado y secreto distinto", () => {
    const { jwt } = setup();
    const token = jwt.sign(AGENT);
    const [h, p, s] = token.split(".") as [string, string, string];
    const tampered = b64({ ...JSON.parse(Buffer.from(p, "base64url").toString()), role: "owner" });
    expect(jwt.verify(`${h}.${tampered}.${s}`)).toBeNull();
    expect(jwt.verify(`${h}.${p}.${s.slice(0, -2)}AA`)).toBeNull();
    expect(setup([OTHER]).jwt.verify(token)).toBeNull();
  });

  it("rechaza alg none, otros algoritmos y encabezados con kid", () => {
    const { jwt, clock } = setup();
    const now = Math.floor(clock.now().getTime() / 1000);
    const payload = { ...AGENT, aud: "panel", iss: "iss", iat: now, exp: now + 60 };
    expect(jwt.verify(`${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.`)).toBeNull();
    const withAlg = (header: unknown): string => {
      const input = `${b64(header)}.${b64(payload)}`;
      return `${input}.${sign(SECRET, input)}`;
    };
    expect(jwt.verify(withAlg({ alg: "HS512", typ: "JWT" }))).toBeNull();
    expect(jwt.verify(withAlg({ alg: "HS256", typ: "JWT", kid: "x" }))).toBeNull();
    expect(jwt.verify(forge(payload))).toEqual({ ...AGENT, aud: "panel" });
  });

  it("valida los claims aun con firma correcta", () => {
    const { jwt, clock } = setup();
    const now = Math.floor(clock.now().getTime() / 1000);
    const ok = { ...AGENT, aud: "panel", iss: "iss", iat: now, exp: now + 60 };
    expect(jwt.verify(forge(ok))).toEqual({ ...AGENT, aud: "panel" });
    expect(jwt.verify(forge({ ...ok, sid: undefined }))).toBeNull(); // sin sesion
    expect(jwt.verify(forge({ ...ok, sid: "no-uuid" }))).toBeNull();
    expect(jwt.verify(forge({ ...ok, aud: undefined }))).toBeNull(); // sin audiencia
    expect(jwt.verify(forge({ ...ok, aud: "admin" }))).toBeNull(); // rol de tenant con aud de admin
    expect(jwt.verify(forge({ ...ok, aud: "otra" }))).toBeNull();
    expect(
      jwt.verify(forge({ ...ok, role: "superadmin", tid: null, mfa: true, aud: "panel" })),
    ).toBeNull(); // superadmin con aud de panel
    expect(jwt.verify(forge({ ...ok, iss: "otro" }))).toBeNull();
    expect(jwt.verify(forge({ ...ok, sub: "no-uuid" }))).toBeNull();
    expect(jwt.verify(forge({ ...ok, role: "root" }))).toBeNull();
    expect(jwt.verify(forge({ ...ok, tid: null }))).toBeNull(); // rol de tenant sin tenant
    expect(jwt.verify(forge({ ...ok, role: "superadmin", tid: null }))).toBeNull(); // sin mfa
    expect(jwt.verify(forge({ ...ok, iat: now + 3600, exp: now + 3660 }))).toBeNull(); // del futuro
    expect(jwt.verify(forge({ ...ok, exp: now + 86_400 }))).toBeNull(); // vida mayor al TTL
    expect(jwt.verify(forge({ ...ok, exp: now }))).toBeNull();
    expect(jwt.verify(forge({ ...ok, exp: "mañana" }))).toBeNull();
  });

  it("exige la firma en base64url canonico (sin variantes del mismo token)", () => {
    const { jwt } = setup();
    const token = jwt.sign(AGENT);
    const [h, p, s] = token.split(".") as [string, string, string];
    expect(s).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // El ultimo caracter de 43 solo usa 4 bits utiles: cambiar los 2 sobrantes decodifica a los MISMOS bytes.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = alphabet.indexOf(s.at(-1)!);
    const variant = alphabet[(last & ~3) | (((last & 3) + 1) % 4)]!;
    const malleable = `${h}.${p}.${s.slice(0, -1)}${variant}`;
    expect(
      Buffer.from(malleable.split(".")[2]!, "base64url").equals(Buffer.from(s, "base64url")),
    ).toBe(true);
    expect(jwt.verify(malleable)).toBeNull();
    expect(jwt.verify(`${h}.${p}.${s}=`)).toBeNull(); // con relleno
    expect(jwt.verify(`${h}.${p}.${s}A`)).toBeNull(); // mas largo
    expect(jwt.verify(`${h}.${p}.${s.slice(0, -1)}`)).toBeNull(); // mas corto
    expect(jwt.verify(token)).not.toBeNull();
  });

  it("rechaza basura sin lanzar", () => {
    const { jwt } = setup();
    for (const junk of ["", "a", "a.b", "a.b.c.d", "....", "x".repeat(5000), "e30.e30.e30"]) {
      expect(jwt.verify(junk)).toBeNull();
    }
    expect(jwt.verify(undefined as unknown as string)).toBeNull();
  });

  it("rotacion: firma con el secreto nuevo y acepta tokens del anterior", () => {
    const old = setup([OTHER]).jwt.sign(AGENT);
    const { jwt } = setup([SECRET, OTHER]);
    expect(jwt.verify(old)).toEqual({ ...AGENT, aud: "panel" });
    expect(setup([SECRET]).jwt.verify(old)).toBeNull();
    expect(setup([OTHER]).jwt.verify(jwt.sign(AGENT))).toBeNull(); // se firma con el nuevo
  });

  it("exige secretos de 32+ caracteres y TTL <= 900 s", () => {
    const clock = new FakeClock();
    expect(() =>
      createJwtService({ secrets: ["corto"], issuer: "i", ttlSeconds: 60, clock }),
    ).toThrow();
    expect(() => createJwtService({ secrets: [], issuer: "i", ttlSeconds: 60, clock })).toThrow();
    expect(() =>
      createJwtService({ secrets: [SECRET], issuer: "i", ttlSeconds: 901, clock }),
    ).toThrow();
  });
});
