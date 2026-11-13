import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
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

export const CLOUDINARY_API_BASE_URL = "https://api.cloudinary.com";
export const CLOUDINARY_DELIVERY_BASE_URL = "https://res.cloudinary.com";

export interface CloudinaryStorageOptions {
  cloudName: string;
  apiKey: string;
  /** Secreto de la cuenta: solo firma y autentica pedidos del servidor; nunca sale en respuestas ni errores. */
  apiSecret: string;
  /** Raiz de la API (por defecto la real). En pruebas apunta al servidor de fakes (`<origen>/cloudinary`). */
  apiBaseUrl?: string;
  /** Raiz de las URLs de entrega (por defecto `https://res.cloudinary.com`). */
  deliveryBaseUrl?: string;
  /** `upload_preset` firmado (maximo de tamano y formatos del lado de Cloudinary). Opcional. */
  uploadPreset?: string;
  /** Tope de cada intento (ms). */
  timeoutMs?: number;
  /** Reintentos del borrado ante 5xx, 429, corte de red o timeout (no ante 4xx). */
  maxRetries?: number;
  /**
   * `verifyUploaded` corre dentro de la transaccion del request (retiene una conexion): tiene un presupuesto
   * TOTAL corto (por defecto 3000 ms, que incluye los reintentos) y un solo reintento.
   */
  verifyBudgetMs?: number;
  verifyMaxRetries?: number;
  /** Espera base entre reintentos (ms); se duplica en cada uno. */
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
  /** Espera inyectable (pruebas). */
  sleep?: (ms: number) => Promise<void>;
  /** Reloj en ms (pruebas). */
  now?: () => number;
}

const ResourceResponse = z.object({
  public_id: z.string(),
  format: z.string().optional(),
  bytes: z.number().int().nonnegative(),
  resource_type: z.enum(["image", "video", "raw"]),
  type: z.string().optional(),
});
const ListResponse = z.object({
  resources: z.array(
    z.object({
      public_id: z.string(),
      created_at: z.string().optional(),
      bytes: z.number().int().nonnegative().optional(),
      format: z.string().optional(),
    }),
  ),
  next_cursor: z.string().optional(),
});
const DestroyResponse = z.object({ result: z.string() });

/**
 * Implementacion real (HTTP a `api.cloudinary.com`). Sin SDK: `fetch` y `node:crypto`.
 * - Firma de subida: sha1 de los parametros ordenados + secreto (ver `signCloudinaryParams`).
 * - `verifyUploaded`: Admin API `GET /resources/<tipo>/upload/<public_id>` con HTTP Basic.
 * - `destroy`: `POST /<tipo>/destroy` firmado.
 * Cada intento tiene timeout; 5xx/429/red se reintentan de forma acotada con espera creciente; un 4xx no.
 * Ningun error lleva el cuerpo de la respuesta, la URL ni las claves.
 */
export class CloudinaryStorage implements MediaStorage {
  readonly cloudName: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly apiBaseUrl: string;
  private readonly deliveryBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly verifyBudgetMs: number;
  private readonly verifyMaxRetries: number;
  private readonly uploadPreset: string | undefined;
  private readonly retryBaseDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(options: CloudinaryStorageOptions) {
    this.cloudName = options.cloudName;
    this.apiKey = options.apiKey;
    this.apiSecret = options.apiSecret;
    this.apiBaseUrl = (options.apiBaseUrl ?? CLOUDINARY_API_BASE_URL).replace(/\/+$/, "");
    this.deliveryBaseUrl = options.deliveryBaseUrl ?? CLOUDINARY_DELIVERY_BASE_URL;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.verifyBudgetMs = options.verifyBudgetMs ?? 3_000;
    this.verifyMaxRetries = options.verifyMaxRetries ?? 1;
    this.uploadPreset = options.uploadPreset;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 200;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep =
      options.sleep ??
      (async (ms) => {
        await delay(ms);
      });
    this.now = options.now ?? Date.now;
  }

  signUpload(input: SignUploadInput): SignedUpload {
    // Lo que el navegador envia DEBE coincidir con lo firmado: carpeta, timestamp, formatos permitidos y (si
    // hay) id publico y preset. `resource_type` va en la URL y no se firma: `allowed_formats` lo compensa.
    const allowedFormats = input.allowedFormats?.join(",");
    const signature = signCloudinaryParams(
      {
        folder: input.folder,
        public_id: input.publicId,
        timestamp: input.timestamp,
        allowed_formats: allowedFormats,
        upload_preset: this.uploadPreset,
      },
      this.apiSecret,
    );
    return {
      cloudName: this.cloudName,
      apiKey: this.apiKey,
      timestamp: input.timestamp,
      signature,
      folder: input.folder,
      ...(input.publicId === undefined ? {} : { publicId: input.publicId }),
      ...(allowedFormats ? { allowedFormats } : {}),
      ...(this.uploadPreset ? { uploadPreset: this.uploadPreset } : {}),
      resourceType: input.resourceType,
    };
  }

  async verifyUploaded(
    publicId: string,
    resourceType: CloudinaryResourceType,
  ): Promise<UploadedResource | null> {
    const path = publicId.split("/").map(encodeURIComponent).join("/");
    const url = `${this.apiBaseUrl}/v1_1/${encodeURIComponent(this.cloudName)}/resources/${resourceType}/upload/${path}`;
    const basic = Buffer.from(`${this.apiKey}:${this.apiSecret}`).toString("base64");
    const res = await this.send(
      "verify",
      url,
      { method: "GET", headers: { Authorization: `Basic ${basic}`, Accept: "application/json" } },
      { retries: this.verifyMaxRetries, budgetMs: this.verifyBudgetMs },
    );
    if (res.status === 404) return null;
    if (res.status !== 200) throw new MediaStorageError("rejected", "verify", res.status);
    const parsed = ResourceResponse.safeParse(res.body);
    if (!parsed.success || parsed.data.public_id !== publicId) {
      throw new MediaStorageError("invalid_response", "verify", res.status);
    }
    const { data } = parsed;
    if (data.resource_type === "raw") return null;
    return {
      publicId: data.public_id,
      resourceType: data.resource_type,
      format: (data.format ?? "").toLowerCase(),
      bytes: data.bytes,
    };
  }

  async listResources(
    prefix: string,
    resourceType: CloudinaryResourceType,
    cursor?: string,
  ): Promise<ListedResources> {
    const query = new URLSearchParams({ prefix, max_results: "100" });
    if (cursor) query.set("next_cursor", cursor);
    const url = `${this.apiBaseUrl}/v1_1/${encodeURIComponent(this.cloudName)}/resources/${resourceType}/upload?${query.toString()}`;
    const basic = Buffer.from(`${this.apiKey}:${this.apiSecret}`).toString("base64");
    const res = await this.send(
      "list",
      url,
      { method: "GET", headers: { Authorization: `Basic ${basic}`, Accept: "application/json" } },
      { retries: this.maxRetries },
    );
    if (res.status !== 200) throw new MediaStorageError("rejected", "list", res.status);
    const parsed = ListResponse.safeParse(res.body);
    if (!parsed.success) throw new MediaStorageError("invalid_response", "list", res.status);
    return {
      resources: parsed.data.resources.map((item) => {
        const created = item.created_at ? new Date(item.created_at) : undefined;
        return {
          publicId: item.public_id,
          resourceType,
          format: (item.format ?? "").toLowerCase(),
          bytes: item.bytes ?? 0,
          ...(created && !Number.isNaN(created.getTime()) ? { createdAt: created } : {}),
        };
      }),
      ...(parsed.data.next_cursor ? { nextCursor: parsed.data.next_cursor } : {}),
    };
  }

  async destroy(publicId: string, resourceType: CloudinaryResourceType): Promise<void> {
    const timestamp = Math.floor(this.now() / 1000);
    // `invalidate`: el CDN deja de servir la copia en cache de un archivo ya borrado.
    const params = { public_id: publicId, timestamp, invalidate: "true" };
    const form = new URLSearchParams({
      public_id: publicId,
      timestamp: String(timestamp),
      invalidate: "true",
      api_key: this.apiKey,
      signature: signCloudinaryParams(params, this.apiSecret),
    });
    const url = `${this.apiBaseUrl}/v1_1/${encodeURIComponent(this.cloudName)}/${resourceType}/destroy`;
    const res = await this.send(
      "destroy",
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
      },
      { retries: this.maxRetries },
    );
    if (res.status !== 200) throw new MediaStorageError("rejected", "destroy", res.status);
    const parsed = DestroyResponse.safeParse(res.body);
    if (!parsed.success) throw new MediaStorageError("invalid_response", "destroy", res.status);
    // "ok" y "not found" son exitos (idempotente); cualquier otro resultado es un rechazo.
    if (parsed.data.result !== "ok" && parsed.data.result !== "not found") {
      throw new MediaStorageError("rejected", "destroy", res.status);
    }
  }

  deliveryUrls(
    type: "image" | "video" | "floorplan" | "tour",
    publicId: string,
    format?: string,
  ): DeliveryUrls {
    return buildDeliveryUrls(this.deliveryBaseUrl, this.cloudName, type, publicId, format);
  }

  /**
   * Un pedido con timeout y reintentos acotados. Devuelve cualquier respuesta que no sea 5xx/429 (el
   * llamador decide sobre los 4xx). Agotados los reintentos lanza `unavailable`.
   */
  private async send(
    operation: "verify" | "destroy" | "list",
    url: string,
    init: RequestInit,
    policy: { retries: number; budgetMs?: number },
  ): Promise<{ status: number; body: unknown }> {
    let lastStatus: number | undefined;
    const startedAt = performance.now();
    for (let attempt = 0; attempt <= policy.retries; attempt += 1) {
      if (attempt > 0) await this.sleep(this.retryBaseDelayMs * 2 ** (attempt - 1));
      // Con presupuesto total, cada intento usa lo que queda; sin nada que gastar no se intenta de nuevo.
      const remaining =
        policy.budgetMs === undefined
          ? Infinity
          : policy.budgetMs - (performance.now() - startedAt);
      if (attempt > 0 && remaining < 50) break;
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          ...init,
          redirect: "error",
          signal: AbortSignal.timeout(Math.max(1, Math.floor(Math.min(this.timeoutMs, remaining)))),
        });
      } catch {
        // Timeout, corte de red o redireccion: el motivo puede contener la URL, asi que no se propaga.
        lastStatus = undefined;
        continue;
      }
      if (response.status === 429 || response.status >= 500) {
        lastStatus = response.status;
        await response.body?.cancel().catch(() => undefined);
        continue;
      }
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      return { status: response.status, body };
    }
    throw new MediaStorageError("unavailable", operation, lastStatus);
  }
}
