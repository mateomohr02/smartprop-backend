import { crc32 } from "node:zlib";

/**
 * Lector minimo de ZIP "stored" para las pruebas de la exportacion (M8-04): recorre el directorio central, verifica el CRC-32 de
 * cada entrada y devuelve `nombre -> contenido`. No admite compresion (el escritor de `export.files.ts` no la usa).
 */
export function readZip(buffer: Buffer): Record<string, Buffer> {
  const endAt = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (endAt < 0) throw new Error("no es un ZIP: falta el registro final");
  const count = buffer.readUInt16LE(endAt + 10);
  let offset = buffer.readUInt32LE(endAt + 16);
  const out: Record<string, Buffer> = {};
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("directorio central invalido");
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localAt = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (method !== 0) throw new Error("solo se admite el metodo stored");
    if (buffer.readUInt32LE(localAt) !== 0x04034b50) throw new Error("entrada local invalida");
    const localName = buffer.readUInt16LE(localAt + 26);
    const localExtra = buffer.readUInt16LE(localAt + 28);
    const start = localAt + 30 + localName + localExtra;
    const data = buffer.subarray(start, start + size);
    if (crc32(data) !== crc) throw new Error(`CRC invalido en ${name}`);
    out[name] = Buffer.from(data);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return out;
}
