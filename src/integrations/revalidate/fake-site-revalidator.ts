import {
  RevalidateError,
  type RevalidateRequest,
  type SiteRevalidator,
} from "./site-revalidator.js";

/**
 * Implementacion falsa en memoria (pruebas unitarias, de integracion y arnes E2E): registra lo que el worker
 * pidio y `failNext` simula un sitio caido.
 */
export class FakeSiteRevalidator implements SiteRevalidator {
  readonly calls: Array<Omit<RevalidateRequest, "signal">> = [];
  /** Si es mayor que 0, la proxima llamada falla (y lo decrementa). */
  failNext = 0;
  /** Si es `true`, TODAS las llamadas fallan. */
  alwaysFail = false;

  revalidate(request: RevalidateRequest): Promise<void> {
    this.calls.push({
      host: request.host,
      secret: request.secret,
      tags: [...request.tags],
      idempotencyKey: request.idempotencyKey,
    });
    if (this.alwaysFail || this.failNext > 0) {
      if (this.failNext > 0) this.failNext -= 1;
      return Promise.reject(new RevalidateError("unavailable", 503));
    }
    return Promise.resolve();
  }

  reset(): void {
    this.calls.length = 0;
    this.failNext = 0;
    this.alwaysFail = false;
  }
}
