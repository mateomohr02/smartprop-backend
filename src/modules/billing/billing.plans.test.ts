import { describe, expect, it } from "vitest";
import {
  acceptablePreviousAmounts,
  clearProviderAmountSync,
  isUnpaidAltaSnapshot,
  markProviderAmountSync,
  snapshotFor,
} from "./billing.plans.js";
import { buildFeaturesSnapshot } from "@smartprop/shared";

const fresh = () => ({
  providerAmountTarget: null as number | null,
  providerAmountPrevious: null as number | null,
  providerAmountTargetSince: null as Date | null,
  providerAmountPushed: null as number[] | null,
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
      providerAmountPushed: null,
    });
  });

  it("con la marca activa, otro upgrade conserva el previo y la fecha mas viejos (lo que Mercado Pago aun cobra)", () => {
    const sub = fresh();
    markProviderAmountSync(sub, { previousPrice: 111_100, target: 222_200, now: t0 });
    sub.providerAmountPushed = [222_200]; // un PUT en vuelo o ya empujado
    markProviderAmountSync(sub, { previousPrice: 222_200, target: 333_300, now: t1 });
    expect(sub).toEqual({
      providerAmountTarget: 333_300,
      providerAmountPrevious: 111_100,
      providerAmountTargetSince: t0,
      providerAmountPushed: [222_200],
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
  it("los montos aceptables son el previo y los empujados mientras la marca este activa y dentro del tope; despues, ninguno", () => {
    const sub = {
      providerAmountTarget: 333_300,
      providerAmountPrevious: 111_100,
      providerAmountTargetSince: t0,
      providerAmountPushed: [222_200],
    };
    const day = 86_400_000;
    const at = (days: number) => new Date(t0.getTime() + days * day);
    expect(acceptablePreviousAmounts(sub, at(0), 14)).toEqual([111_100, 222_200]);
    expect(acceptablePreviousAmounts(sub, at(14), 14)).toEqual([111_100, 222_200]);
    expect(acceptablePreviousAmounts(sub, new Date(at(14).getTime() + 1), 14)).toEqual([]);
    expect(acceptablePreviousAmounts({ ...sub, providerAmountTarget: null }, at(1), 14)).toEqual(
      [],
    );
    expect(
      acceptablePreviousAmounts({ ...sub, providerAmountTargetSince: null }, at(1), 14),
    ).toEqual([]);
    expect(acceptablePreviousAmounts({ ...sub, providerAmountPushed: null }, at(1), 14)).toEqual([
      111_100,
    ]);
  });
});

describe("«fila sin features» = «alta sin pagar» (D24, D45)", () => {
  it("el alta nace con snapshot vacio: es un alta sin pagar y el checkout puede reapuntarla", () => {
    expect(isUnpaidAltaSnapshot(buildFeaturesSnapshot("premium", []))).toBe(true);
  });

  it("una fila que habilita features (bonificada o ya pagada) no lo es: el checkout no la toca", () => {
    expect(isUnpaidAltaSnapshot(snapshotFor({ slug: "base", features: ["blog"] }))).toBe(false);
    expect(isUnpaidAltaSnapshot(buildFeaturesSnapshot("premium", ["blog", "i18n"]))).toBe(false);
  });

  it("un plan sin features cae del lado de alta sin pagar (inocuo: no habilita nada que perder)", () => {
    expect(isUnpaidAltaSnapshot(snapshotFor({ slug: "base", features: [] }))).toBe(true);
  });

  it("falla cerrado: un snapshot ilegible o con claves desconocidas no habilita nada, asi que cuenta como sin features", () => {
    expect(isUnpaidAltaSnapshot(null)).toBe(true);
    expect(isUnpaidAltaSnapshot({ features: ["no-existe"] })).toBe(true);
  });
});
