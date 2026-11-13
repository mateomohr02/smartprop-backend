import { describe, expect, it } from "vitest";
import { daysOnMarket, localDate } from "./listing.days.js";

const CBA = "America/Argentina/Cordoba"; // UTC-3, sin horario de verano
const SAO = "America/Sao_Paulo";

describe("localDate", () => {
  it("usa la fecha de calendario de la zona horaria, no la de UTC", () => {
    expect(localDate(new Date("2026-11-12T02:00:00Z"), CBA)).toBe("2026-11-11");
    expect(localDate(new Date("2026-11-12T02:00:00Z"), "UTC")).toBe("2026-11-12");
  });
});

describe("daysOnMarket", () => {
  it("es null si nunca se publico", () => {
    expect(daysOnMarket(null, null, new Date("2026-11-12T00:00:00Z"), CBA)).toBeNull();
  });

  it("cuenta dias de calendario locales hasta ahora si sigue abierta", () => {
    const published = new Date("2026-11-11T12:00:00Z");
    expect(daysOnMarket(published, null, new Date("2026-11-11T20:00:00Z"), CBA)).toBe(0);
    expect(daysOnMarket(published, null, new Date("2026-11-16T12:00:00Z"), CBA)).toBe(5);
  });

  it("el corte de dia es el del tenant: 23:30 y 00:30 locales son dias distintos aunque UTC los junte", () => {
    // 2026-11-11 23:30 en Cordoba = 02:30Z del 12; 2026-11-12 00:30 en Cordoba = 03:30Z del 12.
    const late = new Date("2026-11-12T02:30:00Z");
    const next = new Date("2026-11-12T03:30:00Z");
    expect(daysOnMarket(late, null, next, CBA)).toBe(1);
    expect(daysOnMarket(late, null, next, "UTC")).toBe(0);
  });

  it("se congela en la fecha de cierre", () => {
    const published = new Date("2026-11-01T12:00:00Z");
    const closed = new Date("2026-11-04T12:00:00Z");
    expect(daysOnMarket(published, closed, new Date("2027-05-01T00:00:00Z"), SAO)).toBe(3);
  });

  it("nunca es negativo", () => {
    expect(
      daysOnMarket(new Date("2026-11-12T12:00:00Z"), null, new Date("2026-11-11T12:00:00Z"), CBA),
    ).toBe(0);
  });
});
