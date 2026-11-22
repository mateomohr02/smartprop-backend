import { toDayKey } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import {
  capOpenWindows,
  lastDueDay,
  openDayWindows,
  pendingDays,
  rawRetentionCutoffDay,
  summaryWindow,
  zonedDayStart,
} from "./metrics.time.js";

const CORDOBA = "America/Argentina/Cordoba"; // UTC-3, sin horario de verano
const SAO_PAULO = "America/Sao_Paulo"; // UTC-3 desde 2019, sin horario de verano
const SANTIAGO = "America/Santiago"; // horario de verano: UTC-3 (verano) / UTC-4 (invierno)
const MADRID = "Europe/Madrid"; // UTC+1 / UTC+2

describe("zonedDayStart: medianoche local de un dia, en UTC", () => {
  it("zonas sin horario de verano: medianoche = 03:00 UTC", () => {
    expect(zonedDayStart("2026-11-14", CORDOBA).toISOString()).toBe("2026-11-14T03:00:00.000Z");
    expect(zonedDayStart("2026-11-14", SAO_PAULO).toISOString()).toBe("2026-11-14T03:00:00.000Z");
    expect(zonedDayStart("2026-11-14", "UTC").toISOString()).toBe("2026-11-14T00:00:00.000Z");
  });

  it("zona al este de UTC: la medianoche local cae el dia UTC anterior", () => {
    expect(zonedDayStart("2026-01-15", MADRID).toISOString()).toBe("2026-01-14T23:00:00.000Z");
  });

  it("DST: el desfase cambia el dia del cambio de hora (Europa, domingo 25/10/2026: el dia dura 25 h)", () => {
    // Antes del cambio UTC+2 (medianoche = 22:00Z), despues UTC+1.
    expect(zonedDayStart("2026-10-25", MADRID).toISOString()).toBe("2026-10-24T22:00:00.000Z");
    expect(zonedDayStart("2026-10-26", MADRID).toISOString()).toBe("2026-10-25T23:00:00.000Z");
    const day = summaryWindow("2026-10-25", MADRID, null);
    expect((day.windowEnd.getTime() - day.windowStart.getTime()) / 3_600_000).toBe(25);
  });

  it("DST: primavera (domingo 29/03/2026 en Madrid): el dia dura 23 h", () => {
    const day = summaryWindow("2026-03-29", MADRID, null);
    expect((day.windowEnd.getTime() - day.windowStart.getTime()) / 3_600_000).toBe(23);
  });

  it("DST sin medianoche: en Santiago el cambio de hora salta las 00:00; el dia empieza en el primer instante valido", () => {
    // 2026-09-06 en Santiago: a las 00:00 los relojes pasan a las 01:00 (UTC-4 -> UTC-3).
    const start = zonedDayStart("2026-09-06", SANTIAGO);
    expect(start.toISOString()).toBe("2026-09-06T04:00:00.000Z");
    // El dia anterior termina donde empieza este (contiguos) y ningun instante queda sin dia.
    const previous = summaryWindow("2026-09-05", SANTIAGO, null);
    expect(previous.windowEnd.getTime()).toBe(start.getTime());
  });

  it("los dias consecutivos de cualquier zona son contiguos y estrictamente crecientes (un ano entero)", () => {
    for (const zone of [CORDOBA, MADRID, SANTIAGO, "Australia/Lord_Howe", "Asia/Kolkata"]) {
      let previous = zonedDayStart("2026-01-01", zone).getTime();
      for (let i = 1; i <= 365; i += 1) {
        const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
        const start = zonedDayStart(day, zone).getTime();
        expect(start, `${zone} ${day}`).toBeGreaterThan(previous);
        previous = start;
      }
    }
  });
});

describe("MET-05: el evento de las 23:30 locales cuenta en SU dia y no en el siguiente", () => {
  const inWindow = (at: string, day: string, zone: string): boolean => {
    const window = summaryWindow(day, zone, null);
    const t = new Date(at).getTime();
    return t >= window.windowStart.getTime() && t < window.windowEnd.getTime();
  };

  it("Cordoba: 23:30 locales = 02:30Z del dia siguiente, pero es del dia 14", () => {
    const at = "2026-11-15T02:30:00Z"; // 23:30 del 14 en Cordoba
    expect(toDayKey(new Date(at), CORDOBA)).toBe("2026-11-14");
    expect(inWindow(at, "2026-11-14", CORDOBA)).toBe(true);
    expect(inWindow(at, "2026-11-15", CORDOBA)).toBe(false);
  });

  it("Sao Paulo y Cordoba reciben el mismo instante, cada uno en su zona", () => {
    // 23:30 locales en Sao Paulo (UTC-3) es el mismo instante que en Cordoba; en Madrid ya es el dia siguiente.
    const at = "2026-11-15T02:30:00Z";
    expect(inWindow(at, "2026-11-14", SAO_PAULO)).toBe(true);
    expect(inWindow(at, "2026-11-15", MADRID)).toBe(true);
    expect(inWindow(at, "2026-11-14", MADRID)).toBe(false);
  });

  it("el limite exacto: 00:00 locales es del dia nuevo, 23:59:59.999 del anterior", () => {
    expect(inWindow("2026-11-15T02:59:59.999Z", "2026-11-14", CORDOBA)).toBe(true);
    expect(inWindow("2026-11-15T03:00:00.000Z", "2026-11-14", CORDOBA)).toBe(false);
    expect(inWindow("2026-11-15T03:00:00.000Z", "2026-11-15", CORDOBA)).toBe(true);
  });
});

describe("cambio de zona horaria: las ventanas siguen contiguas (ni huecos ni solapes)", () => {
  it("hacia el este (Cordoba -> Madrid): la ventana siguiente arranca donde termino la anterior, aunque la medianoche nueva sea anterior", () => {
    const first = summaryWindow("2026-11-14", CORDOBA, null); // [14T03:00Z, 15T03:00Z)
    const second = summaryWindow("2026-11-15", MADRID, first.windowEnd);
    expect(second.windowStart.getTime()).toBe(first.windowEnd.getTime());
    // La medianoche de Madrid del 15 es 14T23:00Z (anterior al inicio): no se usa para el inicio, solo el fin natural.
    expect(second.windowEnd.toISOString()).toBe("2026-11-15T23:00:00.000Z");
  });

  it("hacia el oeste (Madrid -> Cordoba): la ventana siguiente cubre el hueco, no lo deja sin dia", () => {
    const first = summaryWindow("2026-11-14", MADRID, null); // [13T23:00Z, 14T23:00Z)
    const second = summaryWindow("2026-11-15", CORDOBA, first.windowEnd);
    expect(second.windowStart.getTime()).toBe(first.windowEnd.getTime());
    expect(second.windowEnd.toISOString()).toBe("2026-11-16T03:00:00.000Z");
  });

  it("un cambio hacia el este mas grande que el dia deja una ventana vacia, nunca negativa", () => {
    const first = summaryWindow("2026-11-14", "Pacific/Pago_Pago", null); // UTC-11
    const second = summaryWindow("2026-11-15", "Pacific/Auckland", first.windowEnd); // UTC+13
    expect(second.windowEnd.getTime()).toBeGreaterThanOrEqual(second.windowStart.getTime());
  });
});

describe("lastDueDay: el dia D vence a las 03:00 locales de D+1", () => {
  it("a las 02:59 locales todavia no vence ayer; a las 03:00 si", () => {
    // 2026-11-15 02:59 en Cordoba = 05:59Z
    expect(lastDueDay(new Date("2026-11-15T05:59:00Z"), CORDOBA)).toBe("2026-11-13");
    expect(lastDueDay(new Date("2026-11-15T06:00:00Z"), CORDOBA)).toBe("2026-11-14");
  });

  it("cada tenant vence en su hora: a las 06:00Z ya paso para Cordoba pero no para Madrid... y al reves", () => {
    const now = new Date("2026-11-15T01:30:00Z"); // 22:30 del 14 en Cordoba; 02:30 del 15 en Madrid
    expect(lastDueDay(now, CORDOBA)).toBe("2026-11-13");
    expect(lastDueDay(now, MADRID)).toBe("2026-11-13");
    const later = new Date("2026-11-15T02:30:00Z"); // 03:30 del 15 en Madrid
    expect(lastDueDay(later, MADRID)).toBe("2026-11-14");
    expect(lastDueDay(later, CORDOBA)).toBe("2026-11-13");
  });
});

describe("pendingDays", () => {
  it("de after+1 a dueThrough, ambos incluidos, acotado por max", () => {
    expect(pendingDays("2026-11-10", "2026-11-13", 10)).toEqual([
      "2026-11-11",
      "2026-11-12",
      "2026-11-13",
    ]);
    expect(pendingDays("2026-11-10", "2026-11-13", 2)).toEqual(["2026-11-11", "2026-11-12"]);
  });

  it("nada pendiente si ya esta al dia", () => {
    expect(pendingDays("2026-11-13", "2026-11-13", 10)).toEqual([]);
    expect(pendingDays("2026-11-14", "2026-11-13", 10)).toEqual([]);
  });
});

describe("retencion del crudo", () => {
  it("conserva 30 dias: el corte es hoy UTC menos 30", () => {
    expect(rawRetentionCutoffDay(new Date("2026-11-14T10:00:00Z"))).toBe("2026-10-15");
  });
});

describe("capOpenWindows: tope del calculo en vivo (los mas recientes)", () => {
  const windows = (n: number) =>
    openDayWindows({
      timezone: CORDOBA,
      today: "2026-11-30",
      from: "2026-11-01",
      to: "2026-11-30",
      marked: [],
      last: null,
    }).slice(0, n);

  it("con menos dias que el tope no recorta ni avisa", () => {
    const capped = capOpenWindows(windows(7), 7);
    expect(capped.truncated).toBe(false);
    expect(capped.windows).toHaveLength(7);
    expect(capOpenWindows([], 7)).toEqual({ windows: [], truncated: false });
  });

  it("con 30 dias sin resumir se quedan los 7 mas recientes y avisa que hay pendientes", () => {
    const capped = capOpenWindows(windows(30), 7);
    expect(capped.truncated).toBe(true);
    expect(capped.windows.map((w) => w.day)).toEqual([
      "2026-11-24",
      "2026-11-25",
      "2026-11-26",
      "2026-11-27",
      "2026-11-28",
      "2026-11-29",
      "2026-11-30",
    ]);
  });

  it("8 dias: el tope exacto es 7 (se descarta el mas viejo) y el orden de entrada no importa", () => {
    const reversed = [...windows(8)].reverse();
    const capped = capOpenWindows(reversed, 7);
    expect(capped.truncated).toBe(true);
    expect(capped.windows[0]!.day).toBe("2026-11-02");
    expect(capped.windows.at(-1)!.day).toBe("2026-11-08");
  });
});

describe("openDayWindows: dias del rango que el panel calcula en vivo (tiempo real)", () => {
  const base = { timezone: CORDOBA, today: "2026-11-14" } as const;
  const days = (windows: Array<{ day: string }>): string[] => windows.map((w) => w.day);

  it("sin ningun resumen: todos los dias del rango hasta hoy, con su ventana natural", () => {
    const windows = openDayWindows({
      ...base,
      from: "2026-11-12",
      to: "2026-11-14",
      marked: [],
      last: null,
    });
    expect(days(windows)).toEqual(["2026-11-12", "2026-11-13", "2026-11-14"]);
    expect(windows[2]!.windowStart.toISOString()).toBe("2026-11-14T03:00:00.000Z");
    expect(windows[2]!.windowEnd.toISOString()).toBe("2026-11-15T03:00:00.000Z");
  });

  it("los dias con marcador no se calculan en vivo; el dia en curso si", () => {
    const windows = openDayWindows({
      ...base,
      from: "2026-11-10",
      to: "2026-11-14",
      marked: ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13"],
      last: { day: "2026-11-13", windowEnd: new Date("2026-11-14T03:00:00Z") },
    });
    expect(days(windows)).toEqual(["2026-11-14"]);
  });

  it("antes de las 03:00 locales el dia de ayer todavia no tiene marcador y tambien se calcula en vivo", () => {
    const windows = openDayWindows({
      ...base,
      from: "2026-11-13",
      to: "2026-11-14",
      marked: ["2026-11-12"],
      last: { day: "2026-11-12", windowEnd: new Date("2026-11-13T03:00:00Z") },
    });
    expect(days(windows)).toEqual(["2026-11-13", "2026-11-14"]);
  });

  it("el primer dia abierto empieza donde termino la ventana del ultimo marcador (la misma cadena del cron)", () => {
    // Cambio de zona: el ultimo marcador termino a las 02:00Z del 14 (no a la medianoche local de hoy).
    const windows = openDayWindows({
      ...base,
      from: "2026-11-14",
      to: "2026-11-14",
      marked: [],
      last: { day: "2026-11-13", windowEnd: new Date("2026-11-14T02:00:00Z") },
    });
    expect(windows[0]!.windowStart.toISOString()).toBe("2026-11-14T02:00:00.000Z");
    expect(windows[0]!.windowEnd.toISOString()).toBe("2026-11-15T03:00:00.000Z");
  });

  it("con el cron caido varios dias, encadena los dias abiertos aunque el rango empiece despues", () => {
    const windows = openDayWindows({
      ...base,
      from: "2026-11-13",
      to: "2026-11-14",
      marked: [],
      last: { day: "2026-11-10", windowEnd: new Date("2026-11-11T03:00:00Z") },
    });
    expect(days(windows)).toEqual(["2026-11-13", "2026-11-14"]);
    expect(windows[0]!.windowStart.toISOString()).toBe("2026-11-13T03:00:00.000Z");
  });

  it("nunca incluye dias futuros (el rango puede terminar despues de hoy)", () => {
    const windows = openDayWindows({
      ...base,
      from: "2026-11-14",
      to: "2026-11-20",
      marked: [],
      last: null,
    });
    expect(days(windows)).toEqual(["2026-11-14"]);
  });

  it("un rango enteramente resumido no pide nada en vivo; un hueco anterior al primer resumen usa su ventana natural", () => {
    expect(
      openDayWindows({
        ...base,
        from: "2026-11-10",
        to: "2026-11-12",
        marked: ["2026-11-10", "2026-11-11", "2026-11-12"],
        last: { day: "2026-11-13", windowEnd: new Date("2026-11-14T03:00:00Z") },
      }),
    ).toEqual([]);
    const gap = openDayWindows({
      ...base,
      from: "2026-11-08",
      to: "2026-11-10",
      marked: ["2026-11-10"],
      last: { day: "2026-11-13", windowEnd: new Date("2026-11-14T03:00:00Z") },
    });
    expect(days(gap)).toEqual(["2026-11-08", "2026-11-09"]);
    expect(gap[0]!.windowStart.toISOString()).toBe("2026-11-08T03:00:00.000Z");
  });

  it("corte de dia con la zona del tenant: a las 02:30Z del 15 en Cordoba todavia es el 14 (hoy)", () => {
    const today = toDayKey(new Date("2026-11-15T02:30:00Z"), CORDOBA);
    const windows = openDayWindows({
      timezone: CORDOBA,
      from: "2026-11-14",
      to: "2026-11-15",
      marked: [],
      last: null,
      today,
    });
    expect(days(windows)).toEqual(["2026-11-14"]);
  });
});
