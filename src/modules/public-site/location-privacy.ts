import { createHmac } from "node:crypto";
import { ARGENTINA_BOUNDS, type GeoPoint } from "@smartprop/shared";

/**
 * Ubicacion aproximada (D9, `showExactLocation = false`, docs/modelo-datos.md §4.2). El sitio dibuja un circulo
 * de `APPROXIMATE_RADIUS_METERS` (300 m) y la API NO entrega el punto real sino el centro de una CELDA.
 *
 * Como funciona: el territorio se parte en una grilla de celdas cuadradas de `CELL_SIZE_METERS` por lado cuya
 * posicion (la "fase") depende de un secreto y del tenant. El centro que se publica es el centro de la celda
 * donde cae el punto, NO una funcion del punto: todos los inmuebles de una misma celda (las unidades de un
 * edificio, los de una misma cuadra) comparten el mismo centro, y el centro solo dice "este inmueble esta en
 * esta celda". Por eso:
 *  - Promediar publicaciones, idiomas o pedidos no converge al punto real (siempre el mismo centro).
 *  - Intersecar los circulos de inmuebles vecinos tampoco: cada circulo es el de SU celda, y la informacion
 *    maxima que revelan es la celda (un cuadrado de ~270 m), nunca algo mas fino. Un desplazamiento
 *    por inmueble (centro = real + vector) si lo permitiria: las diferencias entre centros vecinos delatarian
 *    las distancias reales entre inmuebles.
 *  - Sin el secreto no se conoce la fase de la grilla, asi que el centro no se puede recalcular desde un punto.
 * La distancia del punto real al centro es, como maximo, la media diagonal de la celda (~191 m): siempre
 * dentro del circulo de 300 m que se muestra.
 */
export const CELL_SIZE_METERS = 270;
/** Cota superior de la distancia entre el punto real y el centro publicado (media diagonal + redondeo). */
export const MAX_CENTER_DISTANCE_METERS = 200;

const METERS_PER_DEGREE_LATITUDE = 111_320;
const COORDINATE_DECIMALS = 5;
const UINT32 = 2 ** 32;
const MIN_COSINE = 0.01;

const round = (value: number): number => {
  const factor = 10 ** COORDINATE_DECIMALS;
  return Math.round(value * factor) / factor;
};

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

/** Fase (fraccion de celda, 0 a 1, en cada eje) de la grilla de un tenant. */
function gridPhase(secret: Buffer | string, tenantId: string): { lat: number; lng: number } {
  const digest = createHmac("sha256", secret).update(`public-location:v2:${tenantId}`).digest();
  return { lat: digest.readUInt32BE(0) / UINT32, lng: digest.readUInt32BE(4) / UINT32 };
}

/**
 * Centro (publico) de la celda en la que cae el punto, dentro de la grilla secreta del tenant. Siempre dentro
 * de los limites de Argentina (el contrato `GeoPointSchema` los exige): un centro pegado a la frontera se
 * recorta, lo que solo lo acerca al territorio.
 */
export function approximateCenter(
  secret: Buffer | string,
  tenantId: string,
  point: GeoPoint,
): GeoPoint {
  const phase = gridPhase(secret, tenantId);
  const stepLat = CELL_SIZE_METERS / METERS_PER_DEGREE_LATITUDE;
  const originLat = phase.lat * stepLat;
  const row = Math.floor((point.lat - originLat) / stepLat);
  const centerLat = originLat + (row + 0.5) * stepLat;
  // El ancho en grados de la celda depende solo de su fila: es funcion de la celda, no del punto.
  const stepLng =
    CELL_SIZE_METERS /
    (METERS_PER_DEGREE_LATITUDE * Math.max(Math.cos((centerLat * Math.PI) / 180), MIN_COSINE));
  const originLng = phase.lng * stepLng;
  const column = Math.floor((point.lng - originLng) / stepLng);
  const centerLng = originLng + (column + 0.5) * stepLng;
  return {
    lat: round(clamp(centerLat, ARGENTINA_BOUNDS.latMin, ARGENTINA_BOUNDS.latMax)),
    lng: round(clamp(centerLng, ARGENTINA_BOUNDS.lngMin, ARGENTINA_BOUNDS.lngMax)),
  };
}

/** Distancia en metros entre dos puntos (haversine). La usan las pruebas. */
export function distanceMeters(a: GeoPoint, b: GeoPoint): number {
  const R = 6_371_000;
  const toRad = (deg: number): number => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
