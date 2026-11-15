import {
  CloudinaryExportStorage,
  type CloudinaryExportStorageOptions,
} from "./cloudinary-export-storage.js";
import { FakeExportStorage } from "./fake-export-storage.js";
import type { ExportStorage } from "./export-storage.js";

export {
  CloudinaryExportStorage,
  type CloudinaryExportStorageOptions,
} from "./cloudinary-export-storage.js";
export {
  ExportStorageError,
  exportKeyFor,
  isExportKey,
  type ExportStorage,
  type ExportStorageErrorCode,
} from "./export-storage.js";
export { FakeExportStorage } from "./fake-export-storage.js";

/** Real con credenciales de Cloudinary; falso en memoria sin ellas (solo pruebas y desarrollo: `requireSecurityEnv` lo restringe). */
export function createExportStorage(
  credentials:
    | Pick<CloudinaryExportStorageOptions, "cloudName" | "apiKey" | "apiSecret" | "apiBaseUrl">
    | undefined,
): ExportStorage {
  return credentials ? new CloudinaryExportStorage(credentials) : new FakeExportStorage();
}
