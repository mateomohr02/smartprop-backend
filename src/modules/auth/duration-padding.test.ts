import { describe, expect, it } from "vitest";
import { createDurationPadding } from "./duration-padding.js";

describe("relleno de tiempo adaptativo (B7)", () => {
  it("con pocas muestras usa el piso", () => {
    const padding = createDurationPadding({ floorMs: 300, ceilingMs: 2000 });
    expect(padding.target()).toBe(300);
    for (let i = 0; i < 9; i += 1) padding.record(900);
    expect(padding.target()).toBe(300);
  });

  it("sigue al p99 de las muestras, con piso y techo", () => {
    const padding = createDurationPadding({ floorMs: 100, ceilingMs: 500 });
    // 97 pedidos rapidos y 3 lentos: el p99 cae en los lentos.
    for (let i = 0; i < 97; i += 1) padding.record(40);
    for (let i = 0; i < 3; i += 1) padding.record(300);
    expect(padding.target()).toBe(300);
    // Un solo pedido lento entre 100 no mueve el p99.
    const rare = createDurationPadding({ floorMs: 100, ceilingMs: 500 });
    for (let i = 0; i < 99; i += 1) rare.record(40);
    rare.record(300);
    expect(rare.target()).toBe(100);
    // Si el p99 baja del piso, manda el piso.
    const calm = createDurationPadding({ floorMs: 100, ceilingMs: 500 });
    for (let i = 0; i < 50; i += 1) calm.record(5);
    expect(calm.target()).toBe(100);
    // Si supera el techo, manda el techo (no se amplifica una espera sin limite).
    const slow = createDurationPadding({ floorMs: 100, ceilingMs: 500 });
    for (let i = 0; i < 50; i += 1) slow.record(4000);
    expect(slow.target()).toBe(500);
  });

  it("olvida las muestras viejas (ventana de 200)", () => {
    const padding = createDurationPadding({ floorMs: 0, ceilingMs: 5000 });
    for (let i = 0; i < 50; i += 1) padding.record(1000);
    for (let i = 0; i < 200; i += 1) padding.record(10);
    expect(padding.target()).toBe(10);
  });

  it("rechaza piso/techo incoherentes", () => {
    expect(() => createDurationPadding({ floorMs: 500, ceilingMs: 100 })).toThrow();
    expect(() => createDurationPadding({ floorMs: -1, ceilingMs: 100 })).toThrow();
  });
});
