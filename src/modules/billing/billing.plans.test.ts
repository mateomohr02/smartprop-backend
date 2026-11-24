import { describe, expect, it } from "vitest";
import { clearProviderAmountSync, markProviderAmountSync } from "./billing.plans.js";

const fresh = () => ({
  providerAmountTarget: null as number | null,
  providerAmountPrevious: null as number | null,
  providerAmountTargetSince: null as Date | null,
});

describe("marca de sincronizacion del monto de la preaprobacion (D43.5)", () => {
  const t0 = new Date("2026-11-11T12:00:00.000Z");
  const t1 = new Date("2026-11-12T12:00:00.000Z");

  it("la primera marca guarda el monto objetivo, el previo y la fecha", () => {
    const sub = fresh();
    markProviderAmountSync(sub, { previousPrice: 111_100, target: 222_200, now: t0 });
    expect(sub).toEqual({
      providerAmountTarget: 222_200,
      providerAmountPrevious: 111_100,
      providerAmountTargetSince: t0,
    });
  });

  it("con la marca activa, otro upgrade conserva el previo y la fecha mas viejos (lo que Mercado Pago aun cobra)", () => {
    const sub = fresh();
    markProviderAmountSync(sub, { previousPrice: 111_100, target: 222_200, now: t0 });
    markProviderAmountSync(sub, { previousPrice: 222_200, target: 333_300, now: t1 });
    expect(sub).toEqual({
      providerAmountTarget: 333_300,
      providerAmountPrevious: 111_100,
      providerAmountTargetSince: t0,
    });
  });

  it("una marca heredada sin monto previo toma el precio vigente como previo", () => {
    const sub = { ...fresh(), providerAmountTarget: 222_200 };
    markProviderAmountSync(sub, { previousPrice: 222_200, target: 333_300, now: t1 });
    expect(sub.providerAmountPrevious).toBe(222_200);
    expect(sub.providerAmountTargetSince).toEqual(t1);
  });

  it("limpiar deja las tres columnas en nulo (el monto previo no vale sin marca)", () => {
    const sub = fresh();
    markProviderAmountSync(sub, { previousPrice: 1, target: 2, now: t0 });
    clearProviderAmountSync(sub);
    expect(sub).toEqual(fresh());
  });
});
