import { describe, expect, it } from "vitest";
import { deviceFromUserAgent } from "./metrics.device.js";
import { SPAM_REFERRER_DOMAINS, isSpamReferrerHost } from "./metrics.spam-referrers.js";

describe("dispositivo desde el user-agent", () => {
  it.each([
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit Mobile/15E148", "mobile"],
    ["Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit Chrome Mobile Safari", "mobile"],
    ["Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit", "tablet"],
    ["Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit Chrome Safari", "tablet"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit Chrome", "desktop"],
    ["algo-desconocido", "desktop"],
  ] as const)("%s -> %s", (ua, expected) => {
    expect(deviceFromUserAgent(ua)).toBe(expected);
  });
});

describe("capa 6: referrers de spam", () => {
  it("bloquea el dominio exacto y sus subdominios, sin importar mayusculas", () => {
    expect(isSpamReferrerHost("semalt.com")).toBe(true);
    expect(isSpamReferrerHost("www.semalt.com")).toBe(true);
    expect(isSpamReferrerHost("SEMALT.com")).toBe(true);
  });

  it("no bloquea dominios parecidos ni legitimos", () => {
    expect(isSpamReferrerHost("notsemalt.com")).toBe(false);
    expect(isSpamReferrerHost("semalt.com.ar")).toBe(false);
    expect(isSpamReferrerHost("google.com")).toBe(false);
    expect(isSpamReferrerHost("instagram.com")).toBe(false);
  });

  it("usa la lista que se le pasa", () => {
    expect(isSpamReferrerHost("malo.example", ["malo.example"])).toBe(true);
    expect(isSpamReferrerHost("semalt.com", ["malo.example"])).toBe(false);
  });

  it("la lista por defecto es solo dominios en minusculas, sin esquema ni ruta", () => {
    for (const domain of SPAM_REFERRER_DOMAINS) expect(domain).toMatch(/^[a-z0-9.-]+\.[a-z]+$/);
  });
});
