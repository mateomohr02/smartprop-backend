import { describe, expect, it } from "vitest";
import { isFreshSignatureTimestamp } from "../../integrations/mercadopago/index.js";
import { monthlyCycleEnd } from "./billing.payments.service.js";

describe("monthlyCycleEnd (ciclo mensual que cubre un pago)", () => {
  it.each([
    ["2026-11-11", "2026-12-10"],
    ["2026-11-01", "2026-11-30"],
    ["2026-12-15", "2027-01-14"],
    ["2026-01-31", "2026-02-27"],
    ["2028-01-31", "2028-02-28"],
    ["2026-03-31", "2026-04-29"],
    ["2026-12-31", "2027-01-30"],
  ])("un pago el %s cubre hasta el %s", (day, end) => {
    expect(monthlyCycleEnd(day)).toBe(end);
  });
});

describe("frescura del ts de la firma (+-5 minutos)", () => {
  const now = new Date("2026-11-11T12:00:00Z");
  const sec = Math.floor(now.getTime() / 1000);
  it("acepta segundos y milisegundos dentro de la tolerancia, en ambos sentidos", () => {
    for (const offset of [0, 1, -299, 299, 300, -300]) {
      expect(isFreshSignatureTimestamp(String(sec + offset), now, 300), String(offset)).toBe(true);
      expect(isFreshSignatureTimestamp(String((sec + offset) * 1000), now, 300)).toBe(true);
    }
  });
  it("rechaza fuera de la tolerancia, no numericos y vacios", () => {
    for (const offset of [301, -301, 3600, -86_400]) {
      expect(isFreshSignatureTimestamp(String(sec + offset), now, 300), String(offset)).toBe(false);
      expect(isFreshSignatureTimestamp(String((sec + offset) * 1000), now, 300)).toBe(false);
    }
    for (const bad of ["", "abc", "NaN", "Infinity"]) {
      expect(isFreshSignatureTimestamp(bad, now, 300), bad).toBe(false);
    }
  });
});
