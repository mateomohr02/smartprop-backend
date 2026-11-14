import { describe, expect, it } from "vitest";
import { HmacDailySaltProvider, isValidClientIp, visitorDayHash } from "./metrics.visitor.js";

const SECRET = "s".repeat(40);
const TENANT = "11111111-1111-4111-8111-111111111111";

describe("hash diario del visitante", () => {
  const salts = new HmacDailySaltProvider(SECRET);
  const base = { ip: "203.0.113.7", userAgent: "Mozilla/5.0 (X11; Linux)", tenantId: TENANT };

  it("es sha256 en hex, determinista y sin la IP en claro", () => {
    const hash = visitorDayHash({ ...base, salt: salts.saltFor("2026-11-14") });
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(visitorDayHash({ ...base, salt: salts.saltFor("2026-11-14") }));
    expect(hash).not.toContain("203");
  });

  it("cambia con el dia (sal diaria), el tenant, la IP y el user-agent", () => {
    const ref = visitorDayHash({ ...base, salt: salts.saltFor("2026-11-14") });
    expect(visitorDayHash({ ...base, salt: salts.saltFor("2026-11-15") })).not.toBe(ref);
    expect(
      visitorDayHash({
        ...base,
        tenantId: "22222222-2222-4222-8222-222222222222",
        salt: salts.saltFor("2026-11-14"),
      }),
    ).not.toBe(ref);
    expect(
      visitorDayHash({ ...base, ip: "203.0.113.8", salt: salts.saltFor("2026-11-14") }),
    ).not.toBe(ref);
    expect(
      visitorDayHash({ ...base, userAgent: "Otro", salt: salts.saltFor("2026-11-14") }),
    ).not.toBe(ref);
  });

  it("no colisiona por concatenacion (los campos se separan)", () => {
    const salt = salts.saltFor("2026-11-14");
    expect(visitorDayHash({ ip: "1.1.1.1", userAgent: "ab", tenantId: TENANT, salt })).not.toBe(
      visitorDayHash({ ip: "1.1.1.1a", userAgent: "b", tenantId: TENANT, salt }),
    );
  });

  it("la sal es la misma en todas las replicas que comparten el secreto y distinta con otro secreto", () => {
    expect(new HmacDailySaltProvider(SECRET).saltFor("2026-11-14")).toBe(
      salts.saltFor("2026-11-14"),
    );
    expect(new HmacDailySaltProvider("t".repeat(40)).saltFor("2026-11-14")).not.toBe(
      salts.saltFor("2026-11-14"),
    );
  });

  it("rechaza un secreto corto", () => {
    expect(() => new HmacDailySaltProvider("corto")).toThrow();
  });

  it("valida la IP del visitante (v4 y v6) y rechaza basura", () => {
    expect(isValidClientIp("203.0.113.7")).toBe(true);
    expect(isValidClientIp("2001:db8::1")).toBe(true);
    for (const bad of ["", "no-es-ip", "999.1.1.1", "1.1.1.1, 2.2.2.2", "1.1.1.1\n", undefined]) {
      expect(isValidClientIp(bad), String(bad)).toBe(false);
    }
  });
});
