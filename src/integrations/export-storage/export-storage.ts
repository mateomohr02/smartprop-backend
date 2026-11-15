/**
 * Almacen de los archivos de exportacion a pedido (M8-04, D24) detras de una interfaz: ni el worker ni la API tocan
 * el proveedor desde otro lugar. Hay una implementacion real (`CloudinaryExportStorage`, archivos PRIVADOS, nunca de
 * entrega publica) y una falsa en memoria (`FakeExportStorage`). Las pruebas NUNCA llaman a Cloudinary.
 *
 * Clave del archivo: `smartprop/<tenantId>/exports/<exportId>.zip` (carpeta del tenant, como el resto de los archivos).
 * El contenido lleva datos del tenant (incluso personales, por pedido): solo se entrega por una URL FIRMADA de vida
 * corta; el archivo se borra a los 7 dias.
 */
export interface ExportStorage {
  /** Guarda el archivo (privado). Lanza `ExportStorageError` si el proveedor falla. */
  put(input: { key: string; body: Buffer; contentType: string }): Promise<void>;
  /** URL https firmada que vence en `expiresAt`. No lee ni expone el contenido. */
  signedDownloadUrl(key: string, expiresAt: Date): Promise<string>;
  /** Borra el archivo; borrar uno que ya no existe no es un error. */
  delete(key: string): Promise<void>;
}

export type ExportStorageErrorCode = "unavailable" | "rejected";

export class ExportStorageError extends Error {
  readonly code: ExportStorageErrorCode;
  constructor(code: ExportStorageErrorCode, message: string) {
    super(message);
    this.name = "ExportStorageError";
    this.code = code;
  }
}

const KEY = /^smartprop\/[0-9a-f-]{36}\/exports\/[0-9a-f-]{36}\.zip$/;

/** Clave valida de un archivo de exportacion (la base la exige igual). */
export function isExportKey(value: string): boolean {
  return KEY.test(value);
}

export function exportKeyFor(tenantId: string, exportId: string): string {
  return `smartprop/${tenantId}/exports/${exportId}.zip`;
}
