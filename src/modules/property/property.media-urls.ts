import type { MediaType } from "@smartprop/shared";

/**
 * URLs derivadas de un medio de Cloudinary para el DTO del panel (son avisos: publicas por diseno). La
 * integracion de medios (M3-04) puede reemplazarlas por su propia implementacion; este es el armado por
 * defecto a partir del nombre de la cuenta y del id publico del archivo.
 */
export interface MediaUrls {
  url(cloudinaryId: string, type: MediaType): string;
  thumbnail(cloudinaryId: string, type: MediaType): string;
}

const BASE = "https://res.cloudinary.com";
const THUMBNAIL_TRANSFORM = "c_fill,w_320,h_240,q_auto,f_auto";

export function createMediaUrls(cloudName: string): MediaUrls {
  const resource = (type: MediaType): "image" | "video" => (type === "video" ? "video" : "image");
  return {
    url: (id, type) => `${BASE}/${cloudName}/${resource(type)}/upload/${id}`,
    thumbnail: (id, type) =>
      type === "video"
        ? `${BASE}/${cloudName}/video/upload/so_0,${THUMBNAIL_TRANSFORM}/${id}.jpg`
        : `${BASE}/${cloudName}/image/upload/${THUMBNAIL_TRANSFORM}/${id}`,
  };
}
