import {
  CLOUDINARY_ROOT_FOLDER,
  DEFAULT_LISTING_LOCALE,
  MEDIA_MAX_BYTES,
  getCoverMedia,
  type AltByLocale,
  type MediaType,
  type UploadableMediaType,
} from "@smartprop/shared";
import type { UploadedResource } from "../../integrations/cloudinary/index.js";

/**
 * Carpeta de Cloudinary de un inmueble: `smartprop/<tenantId>/properties/<propertyId>`. Se arma SIEMPRE
 * con el tenant de la sesion y el inmueble ya verificado; nunca con datos del body.
 */
export function mediaFolder(tenantId: string, propertyId: string): string {
  return `${CLOUDINARY_ROOT_FOLDER}/${tenantId}/properties/${propertyId}`;
}

/** Nombre de archivo dentro de la carpeta: un solo segmento seguro (sin `.`, `/` ni `..`). */
const FILE_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * `true` si `cloudinaryId` es exactamente `<carpeta del inmueble>/<archivo>`. Reconstruye el prefijo desde
 * la sesion y exige un unico segmento seguro despues: rechaza otro tenant, otro inmueble, subcarpetas,
 * `..`, `//` y caracteres raros. Es la primera barrera; la segunda es el CHECK de la base.
 */
export function isOwnMediaId(tenantId: string, propertyId: string, cloudinaryId: string): boolean {
  const prefix = `${mediaFolder(tenantId, propertyId)}/`;
  if (!cloudinaryId.startsWith(prefix)) return false;
  return FILE_SEGMENT.test(cloudinaryId.slice(prefix.length));
}

/**
 * `allowed_formats` que se FIRMA en cada subida (nombres de formato de Cloudinary): el navegador debe enviarlo
 * igual. Es lo que impide reusar la firma contra `/raw/upload` o `/auto/upload` para subir html, svg o archivos
 * que no son medios (el `resource_type` va en la URL y no se firma).
 */
export const SIGNED_ALLOWED_FORMATS: Record<UploadableMediaType, readonly string[]> = {
  image: ["jpg", "png", "webp"],
  floorplan: ["jpg", "png", "webp"],
  video: ["mp4"],
};

/** Formatos que Cloudinary informa para cada tipo de medio (D16: jpg, png, webp y mp4). */
const FORMATS: Record<UploadableMediaType, readonly string[]> = {
  image: ["jpg", "jpeg", "png", "webp"],
  floorplan: ["jpg", "jpeg", "png", "webp"],
  video: ["mp4"],
};

/**
 * Compara lo que Cloudinary dice del archivo subido (formato y tamaño reales) con los limites del tipo.
 * Devuelve el motivo para el usuario o `null` si esta bien. No confia en lo que declaro el cliente.
 */
export function describeUploadProblem(
  type: UploadableMediaType,
  resource: UploadedResource,
): string | null {
  if (!FORMATS[type].includes(resource.format)) {
    return "El formato del archivo no es válido. Se aceptan jpg, png, webp y mp4";
  }
  const max = MEDIA_MAX_BYTES[type];
  if (resource.bytes > max) {
    return `El archivo no puede superar los ${String(Math.floor(max / (1024 * 1024)))} MB`;
  }
  if (resource.bytes <= 0) return "El archivo está vacío";
  return null;
}

interface CoverCandidate {
  id: string;
  type: MediaType;
  position: number;
  altByLocale: AltByLocale;
}

/**
 * Regla de L02: una publicacion necesita portada (primera imagen) con texto alternativo en el idioma por
 * defecto. Borrar la portada actual deja la publicacion sin ella si no queda otra imagen que la reemplace
 * con su texto alternativo. Solo importa cuando se borra la portada: borrar otro medio no cambia nada.
 */
export function deletionBreaksCover(media: readonly CoverCandidate[], mediaId: string): boolean {
  const cover = getCoverMedia(media);
  if (cover?.id !== mediaId) return false;
  const next = getCoverMedia(media.filter((item) => item.id !== mediaId));
  const alt = next?.altByLocale[DEFAULT_LISTING_LOCALE];
  return next === undefined || alt === undefined || alt.trim() === "";
}

/** La portada (primera imagen) existe y tiene texto alternativo en el idioma por defecto. */
export function coverIsValid(media: readonly CoverCandidate[]): boolean {
  const alt = getCoverMedia(media)?.altByLocale[DEFAULT_LISTING_LOCALE];
  return alt !== undefined && alt.trim() !== "";
}

/**
 * Regla de L02 para `order` y `PUT media/:mediaId` (se suma a la de borrar): con una publicacion publicada, el
 * cambio no puede dejar la portada sin texto alternativo si antes la tenia (reordenar puede poner otra imagen
 * primera; editar el texto puede vaciar el de la portada). Si ya estaba mal, no se bloquea: no la empeora.
 */
export function changeBreaksCover(
  before: readonly CoverCandidate[],
  after: readonly CoverCandidate[],
): boolean {
  return coverIsValid(before) && !coverIsValid(after);
}
