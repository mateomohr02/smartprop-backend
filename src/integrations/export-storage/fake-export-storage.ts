import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ExportStorageError, isExportKey, type ExportStorage } from "./export-storage.js";

/**
 * Almacen de exportaciones FALSO en memoria (pruebas y desarrollo). Las URLs que firma se verifican con `verifyUrl` (el
 * "servidor de descarga" de las pruebas): firma HMAC sobre clave y vencimiento, que respeta el reloj que se le pase.
 */
export class FakeExportStorage implements ExportStorage {
  readonly files = new Map<string, { body: Buffer; contentType: string }>();
  readonly calls: Array<{ method: "put" | "signedDownloadUrl" | "delete"; key: string }> = [];
  /** Si es `true`, toda llamada falla como una caida transitoria. */
  unavailable = false;
  private readonly secret = randomBytes(24);

  private guard(): void {
    if (this.unavailable) throw new ExportStorageError("unavailable", "almacen no disponible");
  }

  private sign(key: string, expires: number): string {
    return createHmac("sha256", this.secret)
      .update(`${key}|${String(expires)}`)
      .digest("hex");
  }

  put(input: { key: string; body: Buffer; contentType: string }): Promise<void> {
    this.calls.push({ method: "put", key: input.key });
    try {
      this.guard();
      if (!isExportKey(input.key)) throw new ExportStorageError("rejected", "clave invalida");
    } catch (error) {
      return Promise.reject(error as Error);
    }
    this.files.set(input.key, { body: Buffer.from(input.body), contentType: input.contentType });
    return Promise.resolve();
  }

  signedDownloadUrl(key: string, expiresAt: Date): Promise<string> {
    this.calls.push({ method: "signedDownloadUrl", key });
    try {
      this.guard();
      if (!isExportKey(key)) throw new ExportStorageError("rejected", "clave invalida");
    } catch (error) {
      return Promise.reject(error as Error);
    }
    const expires = Math.floor(expiresAt.getTime() / 1000);
    return Promise.resolve(
      `https://exports.example.test/${key}?expires=${String(expires)}&signature=${this.sign(key, expires)}`,
    );
  }

  delete(key: string): Promise<void> {
    this.calls.push({ method: "delete", key });
    try {
      this.guard();
    } catch (error) {
      return Promise.reject(error as Error);
    }
    this.files.delete(key);
    return Promise.resolve();
  }

  /** "Descarga" de la prueba: devuelve el archivo si la URL esta firmada por este almacen y no vencio a `now`. */
  fetch(url: string, now: Date): Buffer | null {
    const parsed = new URL(url);
    const key = parsed.pathname.replace(/^\//, "");
    const expires = Number(parsed.searchParams.get("expires"));
    const signature = parsed.searchParams.get("signature") ?? "";
    if (!Number.isFinite(expires) || expires * 1000 < now.getTime()) return null;
    const expected = Buffer.from(this.sign(key, expires), "hex");
    const received = Buffer.from(signature, "hex");
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;
    return this.files.get(key)?.body ?? null;
  }

  reset(): void {
    this.files.clear();
    this.calls.length = 0;
    this.unavailable = false;
  }
}
