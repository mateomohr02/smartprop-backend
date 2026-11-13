import { createHmac } from "node:crypto";
import { ARGENTINA_BOUNDS, type GeoPoint } from "@smartprop/shared";

/**
 * Ubicacion aproximada (D9, `showExactLocation = false`, docs/modelo-datos.md §4.2). El sitio dibuja un circulo
 * de `APPROXIMATE_RADIUS_METERS` (300 m) y la API NO entrega el punto real sino el centro DESPLAZADO.
 *
 * Por que el desplazamiento es determinista y con secreto:
 *  - Si fuera aleatorio en cada pedido, promediar varios pedidos convergeria al punto real.
 *  - Si no usara un secreto, cualquiera podria recalcular el desplazamiento del inmueble y deshacerlo.
 * El vector (angulo y distancia) sale de HMAC-SHA256(secreto, id del INMUEBLE): un mismo inmueble tiene un
 * mismo centro en todas sus publicaciones, idiomas y pedidos. La distancia es uniforme en un disco de
 * `MAX_DISPLACEMENT_METERS`, asi que el punto real queda a menos de 200 m del centro (dentro del circulo de
 * 300 m que se muestra) y, conocido el centro, el real es igual de probable en cualquier lugar de ese disco.
 */
export const MAX_DISPLACEMENT_METERS = 200;

const METERS_PER_DEGREE_LATITUDE = 111_320;
const COORDINATE_DECIMALS = 5;
const UINT32 = 2 ** 32;

const LOCATION_KEY_LABEL = "smartprop:public-location:v1";

/** Subclave del secreto de ubicacion a partir de la clave maestra de cifrado (no se reutiliza la clave tal cual). */
export function deriveLocationKey(masterKey: string): Buffer {
  if (masterKey.length === 0)
    throw new Error("La clave maestra del secreto de ubicacion esta vacia");
  return createHmac("sha256", masterKey).update(LOCATION_KEY_LABEL).digest();
}

const round = (value: number): number => {
  const factor = 10 ** COORDINATE_DECIMALS;
  return Math.round(value * factor) / factor;
};

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

/**
 * Centro desplazado del circulo para un inmueble. Siempre dentro de los limites de Argentina (el contrato
 * `GeoPointSchema` los exige): un punto pegado a la frontera se recorta, lo que solo lo acerca al real.
 */
export function displaceLocation(
  secret: Buffer | string,
  propertyId: string,
  point: GeoPoint,
): GeoPoint {
  const digest = createHmac("sha256", secret).update(`property:${propertyId}`).digest();
  const angle = (digest.readUInt32BE(0) / UINT32) * 2 * Math.PI;
  const distance = MAX_DISPLACEMENT_METERS * Math.sqrt(digest.readUInt32BE(4) / UINT32);
  const dLat = (distance * Math.cos(angle)) / METERS_PER_DEGREE_LATITUDE;
  const dLng =
    (distance * Math.sin(angle)) /
    (METERS_PER_DEGREE_LATITUDE * Math.max(Math.cos((point.lat * Math.PI) / 180), 0.01));
  return {
    lat: round(clamp(point.lat + dLat, ARGENTINA_BOUNDS.latMin, ARGENTINA_BOUNDS.latMax)),
    lng: round(clamp(point.lng + dLng, ARGENTINA_BOUNDS.lngMin, ARGENTINA_BOUNDS.lngMax)),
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
