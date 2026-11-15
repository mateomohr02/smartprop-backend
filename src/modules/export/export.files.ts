import { crc32 } from "node:zlib";

/**
 * Archivos de la exportacion a pedido (M8-04): CSV (RFC 4180) y un ZIP minimo "stored" (sin compresion) que junta un CSV
 * por conjunto de datos. Sin dependencias: el volumen es acotado (`MAX_EXPORT_ROWS` por conjunto) y el ZIP evita mezclar
 * conjuntos con columnas distintas en un solo CSV.
 */

/** Tope de filas por conjunto de datos: acota la memoria del worker y el tamano del archivo. */
export const MAX_EXPORT_ROWS = 50_000;

const NUL = String.fromCharCode(0);
/** Marca de orden de bytes UTF-8 (Excel abre bien los acentos). */
const BOM = String.fromCharCode(0xfeff);

export type CsvCell = string | number | boolean | Date | null | undefined;

/**
 * Celda en CSV. Un texto que empieza con `=`, `+`, `-`, `@`, tabulacion o retorno de carro se antepone con `'`: una hoja de
 * calculo no lo ejecuta como formula (inyeccion de formulas a traves de lo que escribio un visitante). Se encomilla si lleva
 * coma, comillas o saltos de linea. Los numeros y las fechas (ISO) no se tocan.
 */
export function csvCell(value: CsvCell): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  let text = value.split(NUL).join("");
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** CSV con encabezado, fin de linea CRLF y BOM UTF-8 (Excel abre bien los acentos). */
export function toCsv(headers: readonly string[], rows: ReadonlyArray<readonly CsvCell[]>): Buffer {
  const lines = [headers.map(csvCell).join(","), ...rows.map((row) => row.map(csvCell).join(","))];
  return Buffer.from(`${BOM}${lines.join("\r\n")}\r\n`, "utf8");
}

export interface ZipEntry {
  /** Nombre simple (`leads.csv`): sin barras ni `..`. */
  name: string;
  data: Buffer;
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** ZIP "stored" (metodo 0). Marca de fecha fija (1980-01-01): el archivo es reproducible. */
export function toZip(entries: readonly ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    if (!SAFE_NAME.test(entry.name)) throw new Error("nombre de archivo no valido para el ZIP");
    const name = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version necesaria
    local.writeUInt16LE(0x0800, 6); // nombres UTF-8
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10); // hora
    local.writeUInt16LE(0x0021, 12); // fecha 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + entry.data.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}
