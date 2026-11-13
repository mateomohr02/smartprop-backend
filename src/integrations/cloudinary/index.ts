import { CloudinaryStorage, type CloudinaryStorageOptions } from "./cloudinary-storage.js";
import { FakeMediaStorage } from "./fake-media-storage.js";
import type { MediaStorage } from "./media-storage.js";

export {
  CLOUDINARY_API_BASE_URL,
  CLOUDINARY_DELIVERY_BASE_URL,
  CloudinaryStorage,
  type CloudinaryStorageOptions,
} from "./cloudinary-storage.js";
export { FakeMediaStorage, type FakeMediaStorageOptions } from "./fake-media-storage.js";
export {
  MediaStorageError,
  resourceTypeOf,
  type CloudinaryResourceType,
  type DeliveryUrls,
  type ListedResources,
  type MediaStorage,
  type MediaStorageErrorCode,
  type SignUploadInput,
  type SignedUpload,
  type UploadedResource,
} from "./media-storage.js";
export { buildDeliveryUrls, signCloudinaryParams } from "./signing.js";

/** Credenciales de la cuenta, ya validadas por `config/env.ts`. Sin ellas se usa la implementacion falsa. */
export type CloudinaryCredentials = Pick<
  CloudinaryStorageOptions,
  | "cloudName"
  | "apiKey"
  | "apiSecret"
  | "apiBaseUrl"
  | "deliveryBaseUrl"
  | "uploadPreset"
  | "verifyBudgetMs"
>;

/** Real con credenciales; falsa en memoria sin ellas (solo el arnes de pruebas: `requireSecurityEnv` lo restringe). */
export function createMediaStorage(credentials: CloudinaryCredentials | undefined): MediaStorage {
  return credentials ? new CloudinaryStorage(credentials) : new FakeMediaStorage();
}
