import type { IncomingMessage } from "node:http";

/**
 * Cuerpo crudo de cada request, tal como llego: la firma HMAC del sitio cubre el hash de esos bytes,
 * no el JSON re-serializado. `express.json({ verify: captureRawBody })` lo guarda aca.
 */
const rawBodies = new WeakMap<IncomingMessage, Buffer>();

export function captureRawBody(req: IncomingMessage, _res: unknown, buf: Buffer): void {
  rawBodies.set(req, buf);
}

/** Bytes del cuerpo recibido; vacio si el request no tenia cuerpo parseado. */
export function getRawBody(req: IncomingMessage): Buffer {
  return rawBodies.get(req) ?? Buffer.alloc(0);
}
