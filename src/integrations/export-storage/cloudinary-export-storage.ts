import { signCloudinaryParams } from "../cloudinary/signing.js";
import { ExportStorageError, isExportKey, type ExportStorage } from "./export-storage.js";

export interface CloudinaryExportStorageOptions {
  cloudName: string;
  apiKey: string;
  /** Nunca se registra ni viaja en un error. */
  apiSecret: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
  /** Solo pruebas. */
  fetchImpl?: typeof fetch;
  /** Solo pruebas: reloj de la firma. */
  now?: () => number;
}

const DEFAULT_API = "https://api.cloudinary.com";

/**
 * Implementacion REAL sobre Cloudinary: archivos `raw` de tipo `private` (no hay URL publica de entrega; solo la descarga
 * firmada con vencimiento). Solo se construye con credenciales y NUNCA corre en las pruebas (ahi se usa `fetchImpl` con
 * respuestas fijas o el falso). La forma de los pedidos sigue la documentacion publica (`raw/upload`, `raw/download`,
 * `resources/raw/private`); hay que confirmarla contra la cuenta real antes de usarla (ver el informe de M8-04).
 * Ningun error lleva el cuerpo de la respuesta, la URL ni las claves.
 */
export class CloudinaryExportStorage implements ExportStorage {
  private readonly o: Required<Omit<CloudinaryExportStorageOptions, "fetchImpl" | "now">> & {
    fetchImpl: typeof fetch;
    now: () => number;
  };

  constructor(options: CloudinaryExportStorageOptions) {
    this.o = {
      cloudName: options.cloudName,
      apiKey: options.apiKey,
      apiSecret: options.apiSecret,
      apiBaseUrl: (options.apiBaseUrl ?? DEFAULT_API).replace(/\/+$/, ""),
      timeoutMs: options.timeoutMs ?? 20_000,
      fetchImpl: options.fetchImpl ?? fetch,
      now: options.now ?? (() => Date.now()),
    };
  }

  private base(): string {
    return `${this.o.apiBaseUrl}/v1_1/${encodeURIComponent(this.o.cloudName)}`;
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await this.o.fetchImpl(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(this.o.timeoutMs),
      });
    } catch {
      throw new ExportStorageError("unavailable", "almacen de exportaciones no disponible");
    }
    if (response.status === 429 || response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      throw new ExportStorageError("unavailable", "almacen de exportaciones no disponible");
    }
    return response;
  }

  async put(input: { key: string; body: Buffer; contentType: string }): Promise<void> {
    if (!isExportKey(input.key)) throw new ExportStorageError("rejected", "clave invalida");
    const timestamp = Math.floor(this.o.now() / 1000);
    const params = { public_id: input.key, timestamp, type: "private" };
    const form = new FormData();
    form.set(
      "file",
      new Blob([new Uint8Array(input.body)], { type: input.contentType }),
      "export.zip",
    );
    form.set("api_key", this.o.apiKey);
    form.set("timestamp", String(timestamp));
    form.set("public_id", input.key);
    form.set("type", "private");
    form.set("signature", signCloudinaryParams(params, this.o.apiSecret));
    const response = await this.send(`${this.base()}/raw/upload`, { method: "POST", body: form });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw new ExportStorageError("rejected", "el almacen rechazo el archivo");
  }

  signedDownloadUrl(key: string, expiresAt: Date): Promise<string> {
    if (!isExportKey(key))
      return Promise.reject(new ExportStorageError("rejected", "clave invalida"));
    const timestamp = Math.floor(this.o.now() / 1000);
    const expires = Math.floor(expiresAt.getTime() / 1000);
    const signed = { expires_at: expires, public_id: key, timestamp, type: "private" };
    const query = new URLSearchParams({
      api_key: this.o.apiKey,
      expires_at: String(expires),
      public_id: key,
      timestamp: String(timestamp),
      type: "private",
      signature: signCloudinaryParams(signed, this.o.apiSecret),
    });
    return Promise.resolve(`${this.base()}/raw/download?${query.toString()}`);
  }

  async delete(key: string): Promise<void> {
    if (!isExportKey(key)) throw new ExportStorageError("rejected", "clave invalida");
    const auth = Buffer.from(`${this.o.apiKey}:${this.o.apiSecret}`).toString("base64");
    const query = new URLSearchParams();
    query.append("public_ids[]", key);
    const response = await this.send(`${this.base()}/resources/raw/private?${query.toString()}`, {
      method: "DELETE",
      headers: { Authorization: `Basic ${auth}` },
    });
    await response.body?.cancel().catch(() => undefined);
    // 404: ya no existe (se borra igual).
    if (!response.ok && response.status !== 404) {
      throw new ExportStorageError("rejected", "el almacen rechazo el borrado");
    }
  }
}
