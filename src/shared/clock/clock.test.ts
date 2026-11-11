import { describe, expect, it } from "vitest";
import { FakeClock, isValidTimezone, localDay, startOfLocalDay, SystemClock } from "./index.js";

describe("Clock", () => {
  it("SystemClock devuelve la hora actual", () => {
    const before = Date.now();
    const now = new SystemClock().now().getTime();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });

  it("FakeClock no avanza solo y se mueve con advance/set", () => {
    const clock = new FakeClock("2026-03-01T12:00:00.000Z");
    expect(clock.now().toISOString()).toBe("2026-03-01T12:00:00.000Z");
    expect(clock.now()).not.toBe(clock.now()); // copia: no se puede mutar el reloj desde afuera
    clock.advance(90_000);
    expect(clock.now().toISOString()).toBe("2026-03-01T12:01:30.000Z");
    clock.set("2026-04-01T00:00:00.000Z");
    expect(clock.now().toISOString()).toBe("2026-04-01T00:00:00.000Z");
  });

  it("FakeClock rechaza valores invalidos", () => {
    expect(() => new FakeClock("no-es-fecha")).toThrow(RangeError);
    const clock = new FakeClock();
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(() => clock.advance(Number.NaN)).toThrow(RangeError);
    expect(() => clock.set("x")).toThrow(RangeError);
  });
});

describe("dia local del tenant", () => {
  it("el mismo instante UTC cae en dias distintos segun la zona (corte de dia)", () => {
    const instant = new Date("2026-06-10T01:30:00.000Z");
    expect(localDay(instant, "UTC")).toBe("2026-06-10");
    expect(localDay(instant, "America/Argentina/Cordoba")).toBe("2026-06-09"); // UTC-3
    expect(localDay(instant, "Asia/Tokyo")).toBe("2026-06-10"); // UTC+9
  });

  it("el limite exacto de medianoche local cambia de dia", () => {
    const tz = "America/Argentina/Cordoba";
    expect(localDay(new Date("2026-06-10T02:59:59.999Z"), tz)).toBe("2026-06-09");
    expect(localDay(new Date("2026-06-10T03:00:00.000Z"), tz)).toBe("2026-06-10");
  });

  it("startOfLocalDay devuelve la medianoche local como instante UTC", () => {
    expect(
      startOfLocalDay(
        new Date("2026-06-10T15:00:00.000Z"),
        "America/Argentina/Cordoba",
      ).toISOString(),
    ).toBe("2026-06-10T03:00:00.000Z");
    expect(startOfLocalDay(new Date("2026-06-10T01:30:00.000Z"), "UTC").toISOString()).toBe(
      "2026-06-10T00:00:00.000Z",
    );
  });

  it("startOfLocalDay respeta el horario de verano", () => {
    // Nueva York: el 2026-03-08 empieza en UTC-5 y a las 02:00 pasa a UTC-4.
    expect(
      startOfLocalDay(new Date("2026-03-08T18:00:00.000Z"), "America/New_York").toISOString(),
    ).toBe("2026-03-08T05:00:00.000Z");
    expect(
      startOfLocalDay(new Date("2026-03-09T18:00:00.000Z"), "America/New_York").toISOString(),
    ).toBe("2026-03-09T04:00:00.000Z");
  });

  it("rechaza una zona invalida", () => {
    expect(isValidTimezone("America/Argentina/Cordoba")).toBe(true);
    expect(isValidTimezone("Mars/Olympus")).toBe(false);
    expect(() => localDay(new Date(), "Mars/Olympus")).toThrow(RangeError);
  });
});
