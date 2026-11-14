import { ARGENTINA_BOUNDS, GeoPointSchema, type GeoPoint } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import {
  CELL_SIZE_METERS,
  MAX_CENTER_DISTANCE_METERS,
  approximateCenter,
  distanceMeters,
} from "./location-privacy.js";

const KEY = ["clave", "de", "prueba", "de", "la", "grilla", "123456"].join("-");
const TENANT_A = "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c";
const TENANT_B = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const REAL: GeoPoint = { lat: -32.0312, lng: -60.3105 };

/** Pseudoaleatorio determinista (mulberry32): las pruebas no dependen del azar. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Punto a `meters` hacia el norte y el este del real (aproximacion plana, valida a esta escala). */
const offset = (point: GeoPoint, north: number, east: number): GeoPoint => ({
  lat: point.lat + north / 111_320,
  lng: point.lng + east / (111_320 * Math.cos((point.lat * Math.PI) / 180)),
});

describe("ubicacion aproximada: centro de la celda (approximateCenter)", () => {
  it("es determinista", () => {
    expect(approximateCenter(KEY, TENANT_A, REAL)).toEqual(approximateCenter(KEY, TENANT_A, REAL));
  });

  it("inmuebles con las mismas coordenadas comparten el centro", () => {
    expect(approximateCenter(KEY, TENANT_A, { ...REAL })).toEqual(
      approximateCenter(KEY, TENANT_A, { lat: REAL.lat, lng: REAL.lng }),
    );
  });

  it("el punto real queda siempre dentro del circulo de 300 m (a menos de ~200 m del centro)", () => {
    const next = random(1);
    for (let i = 0; i < 2000; i += 1) {
      const point = { lat: -34 - next() * 8, lng: -64 - next() * 6 };
      const center = approximateCenter(KEY, TENANT_A, point);
      expect(distanceMeters(point, center)).toBeLessThanOrEqual(MAX_CENTER_DISTANCE_METERS);
    }
  });

  it("el centro es funcion de la CELDA, no del punto: todos los puntos de una celda dan el mismo centro", () => {
    const center = approximateCenter(KEY, TENANT_A, REAL);
    // Puntos al azar dentro de ~100 m del centro (la celda mide 270 m): los que caen en su celda dan el mismo centro.
    const next = random(2);
    let sameCell = 0;
    for (let i = 0; i < 500; i += 1) {
      const point = offset(center, (next() - 0.5) * 120, (next() - 0.5) * 120);
      expect(approximateCenter(KEY, TENANT_A, point)).toEqual(center);
      sameCell += 1;
    }
    expect(sameCell).toBe(500);
  });

  it("inmuebles vecinos en la misma celda no revelan nada mas fino: sus centros son identicos", () => {
    const center = approximateCenter(KEY, TENANT_A, REAL);
    const a = approximateCenter(KEY, TENANT_A, offset(center, 60, -40));
    const b = approximateCenter(KEY, TENANT_A, offset(center, -50, 70));
    expect(a).toEqual(b);
  });

  it("los puntos de celdas vecinas dan centros a una celda de distancia (no hay vector por inmueble que restar)", () => {
    const center = approximateCenter(KEY, TENANT_A, REAL);
    const north = approximateCenter(KEY, TENANT_A, offset(center, CELL_SIZE_METERS, 0));
    const east = approximateCenter(KEY, TENANT_A, offset(center, 0, CELL_SIZE_METERS));
    expect(north).not.toEqual(center);
    expect(east).not.toEqual(center);
    expect(distanceMeters(center, north)).toBeGreaterThan(CELL_SIZE_METERS - 5);
    // La fila vecina puede quedar corrida en longitud (el ancho en grados de la celda depende de la fila).
    expect(distanceMeters(center, north)).toBeLessThan(CELL_SIZE_METERS * 1.5);
    expect(distanceMeters(center, east)).toBeGreaterThan(CELL_SIZE_METERS - 5);
    expect(distanceMeters(center, east)).toBeLessThan(CELL_SIZE_METERS + 5);
  });

  it("intersecar los circulos de inmuebles vecinos no acota el punto real mas que su celda", () => {
    // Dos inmuebles muy cercanos que quedan a ambos lados del borde de una celda: el atacante ve DOS centros.
    // La interseccion de los dos circulos de 200 m contiene a ambos, pero tambien contiene puntos de las dos celdas:
    // la region que deduce es mayor que cualquier celda, y el real puede estar en cualquier punto de su celda.
    const center = approximateCenter(KEY, TENANT_A, REAL);
    const edge = offset(center, 0, CELL_SIZE_METERS / 2); // borde este de la celda
    const inside = offset(edge, 0, -3);
    const outside = offset(edge, 0, 3);
    const c1 = approximateCenter(KEY, TENANT_A, inside);
    const c2 = approximateCenter(KEY, TENANT_A, outside);
    expect(c1).not.toEqual(c2);
    // El punto de la celda de c1 que esta mas lejos de c2 sigue dentro del circulo de c1 (no se descarta).
    const farthest = offset(c1, -125, -125);
    expect(approximateCenter(KEY, TENANT_A, farthest)).toEqual(c1);
    expect(distanceMeters(farthest, c1)).toBeLessThanOrEqual(MAX_CENTER_DISTANCE_METERS);
    // Y la unica informacion de c1 es "la celda": cualquier punto de ella produce el mismo c1.
    const next = random(3);
    for (let i = 0; i < 200; i += 1) {
      const sample = offset(c1, (next() - 0.5) * 250, (next() - 0.5) * 250);
      expect(approximateCenter(KEY, TENANT_A, sample)).toEqual(c1);
    }
  });

  it("la grilla depende del secreto y del tenant (la misma coordenada no da el mismo centro en otro tenant)", () => {
    const base = approximateCenter(KEY, TENANT_A, REAL);
    expect(approximateCenter(KEY, TENANT_B, REAL)).not.toEqual(base);
    expect(approximateCenter("otra-clave-de-prueba-de-la-grilla-9", TENANT_A, REAL)).not.toEqual(
      base,
    );
  });

  it("siempre cumple GeoPointSchema, tambien en el borde del territorio (se recorta, no falla)", () => {
    const corners = [
      { lat: ARGENTINA_BOUNDS.latMin, lng: ARGENTINA_BOUNDS.lngMin },
      { lat: ARGENTINA_BOUNDS.latMax, lng: ARGENTINA_BOUNDS.lngMax },
      { lat: ARGENTINA_BOUNDS.latMin, lng: ARGENTINA_BOUNDS.lngMax },
      { lat: ARGENTINA_BOUNDS.latMax, lng: ARGENTINA_BOUNDS.lngMin },
    ];
    for (const corner of corners) {
      expect(GeoPointSchema.safeParse(approximateCenter(KEY, TENANT_A, corner)).success).toBe(true);
    }
  });
});
