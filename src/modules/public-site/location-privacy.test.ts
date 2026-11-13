import { ARGENTINA_BOUNDS, GeoPointSchema } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import {
  MAX_DISPLACEMENT_METERS,
  deriveLocationKey,
  displaceLocation,
  distanceMeters,
} from "./location-privacy.js";

const KEY = deriveLocationKey("clave-maestra-de-prueba");
const REAL = { lat: -32.0312, lng: -60.3105 };
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("ubicacion aproximada: displaceLocation", () => {
  it("es determinista: mismo inmueble y secreto, mismo centro", () => {
    expect(displaceLocation(KEY, id(1), REAL)).toEqual(displaceLocation(KEY, id(1), REAL));
  });

  it("nunca devuelve el punto real y lo deja dentro del circulo de 300 m (max. 200 m + redondeo)", () => {
    for (let n = 1; n <= 500; n += 1) {
      const center = displaceLocation(KEY, id(n), REAL);
      const distance = distanceMeters(REAL, center);
      expect(distance, `inmueble ${String(n)}`).toBeGreaterThan(0);
      expect(distance).toBeLessThanOrEqual(MAX_DISPLACEMENT_METERS + 2);
    }
  });

  it("el vector depende del inmueble y del secreto (no se puede deshacer sin la clave)", () => {
    const other = deriveLocationKey("otra-clave-maestra");
    expect(displaceLocation(KEY, id(1), REAL)).not.toEqual(displaceLocation(KEY, id(2), REAL));
    expect(displaceLocation(KEY, id(1), REAL)).not.toEqual(displaceLocation(other, id(1), REAL));
  });

  it("reparte los centros en todas las direcciones (no hay un sesgo que delate el punto real)", () => {
    let north = 0;
    let east = 0;
    const n = 400;
    for (let i = 1; i <= n; i += 1) {
      const center = displaceLocation(KEY, id(i), REAL);
      if (center.lat > REAL.lat) north += 1;
      if (center.lng > REAL.lng) east += 1;
    }
    for (const count of [north, east]) {
      expect(count).toBeGreaterThan(n * 0.4);
      expect(count).toBeLessThan(n * 0.6);
    }
  });

  it("siempre cumple GeoPointSchema, tambien en el borde del territorio (se recorta, no falla)", () => {
    const corners = [
      { lat: ARGENTINA_BOUNDS.latMin, lng: ARGENTINA_BOUNDS.lngMin },
      { lat: ARGENTINA_BOUNDS.latMax, lng: ARGENTINA_BOUNDS.lngMax },
      { lat: ARGENTINA_BOUNDS.latMin, lng: ARGENTINA_BOUNDS.lngMax },
    ];
    for (const corner of corners) {
      for (let i = 1; i <= 50; i += 1) {
        expect(GeoPointSchema.safeParse(displaceLocation(KEY, id(i), corner)).success).toBe(true);
      }
    }
  });

  it("deriveLocationKey exige una clave y no devuelve la clave tal cual", () => {
    expect(() => deriveLocationKey("")).toThrow();
    expect(deriveLocationKey("k")).toEqual(deriveLocationKey("k"));
    expect(deriveLocationKey("k")).not.toEqual(deriveLocationKey("k2"));
    expect(deriveLocationKey("k")).toHaveLength(32);
  });
});
