import { randomBytes } from "node:crypto";
import {
  MediaStorageError,
  type CloudinaryResourceType,
  type DeliveryUrls,
  type ListedResources,
  type MediaStorage,
  type SignUploadInput,
  type SignedUpload,
  type UploadedResource,
} from "./media-storage.js";
import { buildDeliveryUrls, signCloudinaryParams } from "./signing.js";

export interface FakeMediaStorageOptions {
  cloudName?: string;
  apiKey?: string;
}

/**
 * Implementacion falsa en memoria (pruebas unitarias y de integracion). Los "archivos subidos" se
 * declaran con `addResource`; `signed`, `verified` y `destroyed` registran lo que la API pidio, y
 * `failVerify`/`failDestroy` simulan un proveedor caido. El secreto es aleatorio por instancia (no hay
 * ningun secreto en el repo).
 */
export class FakeMediaStorage implements MediaStorage {
  readonly cloudName: string;
  readonly apiKey: string;
  private readonly secret = randomBytes(24).toString("hex");
  private resources = new Map<string, UploadedResource>();
  private verifyGate: Promise<void> | undefined;

  readonly signed: SignUploadInput[] = [];
  readonly verified: { publicId: string; resourceType: CloudinaryResourceType }[] = [];
  readonly destroyed: { publicId: string; resourceType: CloudinaryResourceType }[] = [];
  /** Si es mayor que 0, la proxima consulta de `verifyUploaded` falla (y lo decrementa). */
  failVerify = 0;
  failDestroy = 0;
  /** Si es mayor que 0, el proximo `listResources` falla (y lo decrementa). */
  failList = 0;
  /** Tamano de pagina de `listResources` (chico en las pruebas para ejercitar la paginacion). */
  listPageSize = 100;
  readonly listed: { prefix: string; resourceType: CloudinaryResourceType }[] = [];

  constructor(options: FakeMediaStorageOptions = {}) {
    this.cloudName = options.cloudName ?? "smartprop-test";
    this.apiKey = options.apiKey ?? "100000000000001";
  }

  /** Simula que el navegador subio un archivo: `verifyUploaded` lo va a encontrar. */
  addResource(resource: UploadedResource): void {
    this.resources.set(`${resource.resourceType}:${resource.publicId}`, { ...resource });
  }

  hasResource(publicId: string, resourceType: CloudinaryResourceType = "image"): boolean {
    return this.resources.has(`${resourceType}:${publicId}`);
  }

  reset(): void {
    this.resources = new Map();
    this.signed.length = 0;
    this.verified.length = 0;
    this.destroyed.length = 0;
    this.failVerify = 0;
    this.failDestroy = 0;
    this.failList = 0;
    this.listed.length = 0;
    this.verifyGate = undefined;
  }

  /** Firma de la propia instancia: permite a las pruebas comprobar la firma sin conocer el secreto. */
  expectedSignature(params: Record<string, string | number | undefined>): string {
    return signCloudinaryParams(params, this.secret);
  }

  signUpload(input: SignUploadInput): SignedUpload {
    this.signed.push({ ...input });
    const allowedFormats = input.allowedFormats?.join(",");
    return {
      cloudName: this.cloudName,
      apiKey: this.apiKey,
      timestamp: input.timestamp,
      signature: signCloudinaryParams(
        {
          folder: input.folder,
          public_id: input.publicId,
          timestamp: input.timestamp,
          allowed_formats: allowedFormats,
        },
        this.secret,
      ),
      folder: input.folder,
      ...(input.publicId === undefined ? {} : { publicId: input.publicId }),
      ...(allowedFormats ? { allowedFormats } : {}),
      resourceType: input.resourceType,
    };
  }

  /**
   * Congela `verifyUploaded` (simula un Cloudinary lento) hasta que se llame a la funcion devuelta. Sirve para
   * probar que un proveedor lento no agota el pool de conexiones.
   */
  blockVerify(): () => void {
    let release: () => void = () => undefined;
    this.verifyGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      this.verifyGate = undefined;
      release();
    };
  }

  async verifyUploaded(
    publicId: string,
    resourceType: CloudinaryResourceType,
  ): Promise<UploadedResource | null> {
    this.verified.push({ publicId, resourceType });
    if (this.verifyGate) await this.verifyGate;
    if (this.failVerify > 0) {
      this.failVerify -= 1;
      throw new MediaStorageError("unavailable", "verify", 503);
    }
    const found = this.resources.get(`${resourceType}:${publicId}`);
    return found ? { ...found } : null;
  }

  listResources(
    prefix: string,
    resourceType: CloudinaryResourceType,
    cursor?: string,
  ): Promise<ListedResources> {
    this.listed.push({ prefix, resourceType });
    if (this.failList > 0) {
      this.failList -= 1;
      return Promise.reject(new MediaStorageError("unavailable", "list", 503));
    }
    const all = [...this.resources.values()]
      .filter((r) => r.resourceType === resourceType && r.publicId.startsWith(prefix))
      .sort((a, b) => a.publicId.localeCompare(b.publicId));
    const start = cursor ? Number(cursor) : 0;
    const page = all.slice(start, start + this.listPageSize).map((r) => ({ ...r }));
    const next = start + this.listPageSize;
    return Promise.resolve({
      resources: page,
      ...(next < all.length ? { nextCursor: String(next) } : {}),
    });
  }

  destroy(publicId: string, resourceType: CloudinaryResourceType): Promise<void> {
    this.destroyed.push({ publicId, resourceType });
    if (this.failDestroy > 0) {
      this.failDestroy -= 1;
      return Promise.reject(new MediaStorageError("unavailable", "destroy", 503));
    }
    this.resources.delete(`${resourceType}:${publicId}`);
    return Promise.resolve();
  }

  deliveryUrls(
    type: "image" | "video" | "floorplan" | "tour",
    publicId: string,
    format?: string,
  ): DeliveryUrls {
    return buildDeliveryUrls("https://res.cloudinary.fake", this.cloudName, type, publicId, format);
  }
}
