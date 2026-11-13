/**
 * Revalidacion del sitio de un tenant (L08) detras de una interfaz: el worker nunca llama al sitio desde otro
 * lugar. Hay una implementacion real (`HttpSiteRevalidator`, `POST https://<dominio>/api/revalidate`) y una
 * falsa en memoria (`FakeSiteRevalidator`). Las pruebas NUNCA llaman a un sitio real.
 *
 * Contrato con el sitio (M4, `apps/site/app/api/revalidate`): `POST /api/revalidate`, cabecera
 * `Authorization: Bearer <REVALIDATE_SECRET del tenant>`, `Idempotency-Key: <clave del job>`, cuerpo JSON
 * `{ "tags": ["tenant:<id>:listings", ...] }`. 200 = tags invalidados (invalidar dos veces es inocuo).
 */
export interface RevalidateRequest {
  /** Dominio propio del tenant (`Tenant.domain`), solo el host: el cliente arma `https://<host>/api/revalidate`. */
  host: string;
  /** `REVALIDATE_SECRET` del tenant, ya descifrado. NUNCA se registra ni viaja en un error. */
  secret: string;
  /** Tags `tenant:<id>:*` y `listing:<id>` a invalidar. */
  tags: readonly string[];
  /** Clave de idempotencia del job del outbox. */
  idempotencyKey: string;
  /** Se cancela cuando vence la reserva del job. */
  signal?: AbortSignal;
}

export interface SiteRevalidator {
  /** Lanza `RevalidateError` si el sitio no responde o rechaza el pedido. */
  revalidate(request: RevalidateRequest): Promise<void>;
}

export type RevalidateErrorCode =
  /** Sin respuesta (timeout, red, redireccion) o 5xx/429: se reintenta. */
  | "unavailable"
  /** El sitio rechazo el pedido (4xx): secreto o ruta incorrectos. El job se reintenta igual (puede ser un despliegue en curso). */
  | "rejected"
  /** El host del tenant no es un dominio valido. */
  | "invalid_host";

/** El mensaje y los campos NUNCA llevan la URL, el secreto, el cuerpo de la respuesta ni los tags: solo el codigo y el status. */
export class RevalidateError extends Error {
  readonly code: RevalidateErrorCode;
  readonly status: number | undefined;

  constructor(code: RevalidateErrorCode, status?: number) {
    super(
      `Revalidacion del sitio: ${code}${status === undefined ? "" : ` (HTTP ${String(status)})`}`,
    );
    this.name = "RevalidateError";
    this.code = code;
    this.status = status;
  }
}
