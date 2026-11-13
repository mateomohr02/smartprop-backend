import {
  IDEMPOTENCY_KEY_HEADER,
  REVALIDATE_AUTH_SCHEME,
  REVALIDATE_PATH,
  SITE_HOST_REGEX,
} from "@smartprop/shared";
import {
  RevalidateError,
  type RevalidateRequest,
  type SiteRevalidator,
} from "./site-revalidator.js";

export interface HttpSiteRevalidatorOptions {
  /** Tope del pedido (ms). Debe ser menor que la reserva del job. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** `true` si `host` es un nombre de dominio publico valido (rechaza IPs, `localhost`, puertos y rutas). */
export function isValidSiteHost(host: string): boolean {
  return SITE_HOST_REGEX.test(host);
}

/**
 * Implementacion real. El host sale de `Tenant.domain` (lo fija el superadmin) y aun asi se valida antes de
 * armar la URL: solo https, sin IP literal ni puerto, sin seguir redirecciones (un redirect podria sacar el
 * secreto del dominio del tenant). Un solo intento por llamada: los reintentos son del outbox.
 */
export class HttpSiteRevalidator implements SiteRevalidator {
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpSiteRevalidatorOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async revalidate(request: RevalidateRequest): Promise<void> {
    const host = request.host.trim().toLowerCase();
    if (!isValidSiteHost(host)) throw new RevalidateError("invalid_host");
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`https://${host}${REVALIDATE_PATH}`, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `${REVALIDATE_AUTH_SCHEME} ${request.secret}`,
          [IDEMPOTENCY_KEY_HEADER]: request.idempotencyKey,
        },
        body: JSON.stringify({ tags: request.tags }),
        signal: request.signal ? AbortSignal.any([timeout, request.signal]) : timeout,
      });
    } catch {
      // Timeout, corte de red o redireccion: el motivo puede contener la URL, asi que no se propaga.
      throw new RevalidateError("unavailable");
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status < 300) return;
    if (response.status === 429 || response.status >= 500) {
      throw new RevalidateError("unavailable", response.status);
    }
    throw new RevalidateError("rejected", response.status);
  }
}
