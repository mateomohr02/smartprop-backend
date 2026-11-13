import { createHash } from "node:crypto";

/** Parametros que Cloudinary NO incluye en la firma. */
const EXCLUDED = new Set(["file", "cloud_name", "resource_type", "api_key", "signature"]);

/**
 * Firma de Cloudinary: sha1 de `k=v&k=v` (parametros ordenados por nombre, sin los excluidos ni los
 * vacios) concatenado con el `api_secret`. Los valores van tal cual (sin codificar).
 */
export function signCloudinaryParams(
  params: Readonly<Record<string, string | number | undefined>>,
  apiSecret: string,
): string {
  const toSign = Object.entries(params)
    .filter(
      (entry): entry is [string, string | number] =>
        !EXCLUDED.has(entry[0]) && entry[1] !== undefined && String(entry[1]) !== "",
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${String(value)}`)
    .join("&");
  return createHash("sha1")
    .update(toSign + apiSecret)
    .digest("hex");
}

/** Url de entrega (puro): original y miniatura derivadas del id publico. */
export function buildDeliveryUrls(
  baseUrl: string,
  cloudName: string,
  type: "image" | "video" | "floorplan" | "tour",
  publicId: string,
  format?: string,
): { url: string; thumbnailUrl: string } {
  const root = `${baseUrl.replace(/\/+$/, "")}/${cloudName}`;
  const path = publicId.split("/").map(encodeURIComponent).join("/");
  if (type === "video") {
    const ext = format ?? "mp4";
    return {
      url: `${root}/video/upload/${path}.${ext}`,
      // Fotograma inicial recortado como miniatura.
      thumbnailUrl: `${root}/video/upload/so_0,c_fill,w_400,h_300,f_jpg/${path}.jpg`,
    };
  }
  return {
    url: `${root}/image/upload/f_auto,q_auto/${path}`,
    thumbnailUrl: `${root}/image/upload/c_fill,w_400,h_300,f_auto,q_auto/${path}`,
  };
}
