import { describe, expect, it } from "vitest";
import { periodStart, periodsOf } from "./metrics.panel.service.js";

describe("periodos de la serie (P1: diario, semanal desde lunes, mensual)", () => {
  it("diario: el propio dia", () => {
    expect(periodStart("2026-11-14", "day")).toBe("2026-11-14");
  });

  it("semanal: el lunes de la semana (sabado 14/11/2026 -> lunes 9/11; el domingo pertenece a la semana que termina)", () => {
    expect(periodStart("2026-11-14", "week")).toBe("2026-11-09");
    expect(periodStart("2026-11-09", "week")).toBe("2026-11-09");
    expect(periodStart("2026-11-15", "week")).toBe("2026-11-09"); // domingo
    expect(periodStart("2026-11-16", "week")).toBe("2026-11-16"); // lunes siguiente
  });

  it("semanal cruzando mes y ano", () => {
    expect(periodStart("2027-01-01", "week")).toBe("2026-12-28");
  });

  it("mensual: el dia 1", () => {
    expect(periodStart("2026-11-30", "month")).toBe("2026-11-01");
    expect(periodStart("2026-02-01", "month")).toBe("2026-02-01");
  });

  it("la serie no tiene huecos: un periodo sin datos existe (vale 0)", () => {
    expect(periodsOf("2026-11-12", "2026-11-15", "day")).toEqual([
      "2026-11-12",
      "2026-11-13",
      "2026-11-14",
      "2026-11-15",
    ]);
    expect(periodsOf("2026-11-12", "2026-11-23", "week")).toEqual([
      "2026-11-09",
      "2026-11-16",
      "2026-11-23",
    ]);
    expect(periodsOf("2026-10-20", "2027-01-05", "month")).toEqual([
      "2026-10-01",
      "2026-11-01",
      "2026-12-01",
      "2027-01-01",
    ]);
  });

  it("un rango de un solo dia da un solo periodo", () => {
    expect(periodsOf("2026-11-14", "2026-11-14", "month")).toEqual(["2026-11-01"]);
    expect(periodsOf("2026-11-14", "2026-11-14", "week")).toEqual(["2026-11-09"]);
  });
});
