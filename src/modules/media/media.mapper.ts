import {
  PropertyMediaDtoSchema,
  getCoverMedia,
  type MediaSignResponseDto,
  type PropertyMediaDto,
} from "@smartprop/shared";
import type { MediaStorage, SignedUpload } from "../../integrations/cloudinary/index.js";
import type { MediaRow } from "../../db/repositories/media.repository.js";

/**
 * Medio como sale de la API (lista blanca: nunca `tenantId`). Las URLs se derivan del id publico; la
 * portada es la primera imagen por `position` de TODOS los medios del inmueble.
 */
export function toMediaDto(
  row: MediaRow,
  all: readonly MediaRow[],
  storage: MediaStorage,
): PropertyMediaDto {
  const cover = getCoverMedia(all);
  const urls = storage.deliveryUrls(row.type, row.cloudinaryId);
  return PropertyMediaDtoSchema.parse({
    id: row.id,
    type: row.type,
    cloudinaryId: row.cloudinaryId,
    url: urls.url,
    thumbnailUrl: urls.thumbnailUrl,
    position: row.position,
    isCover: cover?.id === row.id,
    altByLocale: row.altByLocale,
  });
}

export function toMediaDtos(rows: readonly MediaRow[], storage: MediaStorage): PropertyMediaDto[] {
  return rows.map((row) => toMediaDto(row, rows, storage));
}

/**
 * Respuesta de la firma. Ademas del contrato (`MediaSignResponseDto`) lleva `allowedFormats`: el valor firmado de
 * `allowed_formats`, que el navegador debe enviar igual a Cloudinary. TODO(contracts): agregarlo a `packages/shared`.
 */
export type MediaSignResponse = MediaSignResponseDto & { allowedFormats?: string };

/** Respuesta de la firma: solo lo que necesita el navegador. NUNCA el secreto. */
export function toSignResponse(signed: SignedUpload): MediaSignResponse {
  return {
    cloudName: signed.cloudName,
    apiKey: signed.apiKey,
    timestamp: signed.timestamp,
    signature: signed.signature,
    folder: signed.folder,
    resourceType: signed.resourceType,
    ...(signed.allowedFormats ? { allowedFormats: signed.allowedFormats } : {}),
    ...(signed.uploadPreset ? { uploadPreset: signed.uploadPreset } : {}),
  };
}
